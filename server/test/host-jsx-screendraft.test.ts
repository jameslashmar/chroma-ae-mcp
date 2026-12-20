/**
 * screendraft.jsx run for real under node:vm against the simulated AE DOM: the five guide layers one create makes, the
 * comment that marks them, a second create that moves instead of duplicating, keys that follow a track, the read-back
 * through the comp-space chain and the remove. What the simulation cannot do is evaluate After Effects expressions, so the
 * outline's expression is checked as text (it is run for real only in After Effects: see qa/LIVE-CHECKLIST.md).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

describe("screendraftCreate keys", () => {
  const times = [0, 0.5, 1];
  const goodKeys = () => ({ times: [...times], corners: times.map((t) => CORNERS.map((c) => [c[0] + 10 * t, c[1]])) });
  const bad: Array<[string, (k: any) => void]> = [
    ["a missing corner list", (k) => (k.corners[1] = undefined)],
    ["a short corner list", (k) => (k.corners[1] = k.corners[1].slice(0, 3))],
    ["a point without y", (k) => (k.corners[2][1] = [5])],
    ["a non-finite coordinate", (k) => (k.corners[0][2][0] = "x")],
    ["a NaN time", (k) => (k.times[1] = null)],
  ];
  for (const [what, spoil] of bad) {
    it(`refuses ${what} as bad_args before any layer or undo group`, () => {
      const { comp, A, undo } = scene();
      const keys = goodKeys();
      spoil(keys);
      const begun = undo.begun;
      let err: any;
      try {
        A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, keys, expect: GUARD });
      } catch (e) {
        err = e;
      }
      expect(err?.__kind).toBe("bad_args");
      expect(comp.stack).toHaveLength(1);
      expect(undo.begun).toBe(begun);
    });
  }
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

const isDraft = (l: any) => String(l.comment).startsWith("Chroma AE MCP: ae_screen_draft");

describe("screendraftHide and screendraftShow", () => {
  const SESSION = "s-1";
  const hide = (A: any, compId: number, extra: Record<string, unknown> = {}) => plain(A.screendraftHide({ comp_id: compId, session: SESSION, active_sessions: [SESSION], at: 1_700_000_000_000, ...extra }));
  const show = (A: any, compId: number, extra: Record<string, unknown> = {}) => plain(A.screendraftShow({ comp_id: compId, session: SESSION, active_sessions: [SESSION], ...extra }));
  function drafted() {
    const s = scene();
    s.A.screendraftCreate({ comp_id: s.comp.id, corners: CORNERS, time: 0, expect: GUARD });
    const draftLayers = () => s.comp.stack.filter(isDraft);
    return { ...s, draftLayers };
  }

  it("switches all five layers off in ONE undo group named for the person reading Edit > Undo, and marks each in its own comment", () => {
    const { comp, A, undo, draftLayers } = drafted();
    const before = undo.begun;
    const r = hide(A, comp.id);
    expect(r).toMatchObject({ found: 5, hidden: 5, stale: 0, already: 0, user_off: 0, failed: 0 });
    expect(undo.begun - before).toBe(1);
    expect(undo.labels[undo.labels.length - 1]).toBe("Hide screen draft while measuring");
    expect(undo.ended).toBe(undo.begun);
    for (const l of draftLayers()) {
      expect(l.enabled).toBe(false);
      expect(String(l.comment)).toContain('"hidden_by_tool":{"at":1700000000000,"by":"s-1","was_locked":false}');
      // The draft's own mark and where it was put are still there.
      expect(String(l.comment)).toMatch(/^Chroma AE MCP: ae_screen_draft (UL|UR|LR|LL|outline) \{/);
    }
    expect(String(comp.stack.find((x: any) => x.name === "Screen draft UL")!.comment)).toContain('"time":0');
    // Still found and read as the draft.
    expect(plain(A.screendraftRead({ comp_id: comp.id })).any).toBe(true);
  });

  it("is ONE hide however many renders follow: a second hide of a hidden draft sends no undo group", () => {
    const { comp, A, undo } = drafted();
    hide(A, comp.id);
    const begun = undo.begun;
    const again = hide(A, comp.id);
    expect(again).toMatchObject({ hidden: 0, already: 5 });
    expect(undo.begun).toBe(begun);
  });

  it("show switches everything back on, one group, marks removed, the draft's own comment as it was", () => {
    const { comp, A, undo, draftLayers } = drafted();
    const originals = draftLayers().map((l: any) => String(l.comment));
    hide(A, comp.id);
    const begun = undo.begun;
    const r = show(A, comp.id);
    expect(r).toMatchObject({ shown: 5, failed: 0 });
    expect(undo.begun - begun).toBe(1);
    expect(undo.labels[undo.labels.length - 1]).toBe("Show screen draft again");
    expect(undo.ended).toBe(undo.begun);
    expect(draftLayers().every((l: any) => l.enabled === true)).toBe(true);
    expect(draftLayers().map((l: any) => String(l.comment))).toEqual(originals);
  });

  it("gives every layer back its own state: one the USER switched off stays off and unmarked, a locked one is locked again", () => {
    const { comp, A, draftLayers } = drafted();
    const [a, b] = draftLayers();
    a.enabled = false;
    b.locked = true;
    const r = hide(A, comp.id);
    expect(r).toMatchObject({ hidden: 4, user_off: 1 });
    expect(b.locked).toBe(false);
    expect(String(a.comment)).not.toContain("hidden_by_tool");
    expect(String(b.comment)).toContain('"was_locked":true');
    show(A, comp.id);
    expect(a.enabled).toBe(false);
    expect(b.enabled).toBe(true);
    expect(b.locked).toBe(true);
    expect(String(b.comment)).not.toContain("hidden_by_tool");
    expect(draftLayers().filter((l: any) => l.locked)).toHaveLength(1);
    expect(draftLayers().filter((l: any) => l.enabled)).toHaveLength(4);
  });

  it("leaves selection alone and reaches a draft inside a nested comp", () => {
    const { project, comp, A } = scene();
    const inner = project.addComp("Inner", 480, 270, 4);
    A.screendraftCreate({ comp_id: inner.id, corners: CORNERS, time: 0, expect: GUARD });
    comp.layers.add(inner);
    const plate = comp.stack[comp.stack.length - 1];
    plate.selected = true;
    expect(hide(A, comp.id)).toMatchObject({ found: 5, hidden: 5 });
    expect(inner.stack.filter(isDraft).every((l: any) => l.enabled === false)).toBe(true);
    expect(show(A, comp.id)).toMatchObject({ shown: 5 });
    expect(inner.stack.filter(isDraft).every((l: any) => l.enabled === true)).toBe(true);
    expect(plate.selected).toBe(true);
  });

  it("touches nothing and makes no undo group when there is no draft in the comp tree, or the comp is gone", () => {
    const { comp, A, undo } = scene();
    const begun = undo.begun;
    expect(hide(A, comp.id)).toMatchObject({ found: 0, hidden: 0 });
    expect(show(A, comp.id)).toMatchObject({ shown: 0 });
    expect(hide(A, 99999)).toMatchObject({ missing: true });
    expect(show(A, 99999)).toMatchObject({ missing: true });
    expect(undo.begun).toBe(begun);
  });

  it("a mark whose session is no longer running is stale: show without a session switches it on, one still running is left alone", () => {
    const { comp, A, undo, draftLayers } = drafted();
    hide(A, comp.id);
    // The call that hid it is still running: not stale.
    const begun = undo.begun;
    expect(plain(A.screendraftShow({ comp_id: comp.id, active_sessions: [SESSION] }))).toMatchObject({ shown: 0 });
    expect(undo.begun).toBe(begun);
    expect(draftLayers().every((l: any) => l.enabled === false)).toBe(true);
    // The service died: nobody runs that session any more.
    const r = plain(A.screendraftShow({ comp_id: comp.id, active_sessions: [], label: "Show screen draft again (left off by an earlier call)" }));
    expect(r).toMatchObject({ shown: 5 });
    expect(undo.labels[undo.labels.length - 1]).toBe("Show screen draft again (left off by an earlier call)");
    expect(draftLayers().every((l: any) => l.enabled === true && !String(l.comment).includes("hidden_by_tool"))).toBe(true);
  });

  it("a new hide takes a stale hide over (the layers stay off, marked by the new session) and the new show restores them", () => {
    const { comp, A, draftLayers } = drafted();
    hide(A, comp.id);
    const r = plain(A.screendraftHide({ comp_id: comp.id, session: "s-2", active_sessions: ["s-2"], at: 1_700_000_001_000 }));
    expect(r).toMatchObject({ stale: 5, hidden: 0 });
    expect(draftLayers().every((l: any) => String(l.comment).includes('"by":"s-2"') && !String(l.comment).includes('"by":"s-1"'))).toBe(true);
    // The old session's show finds nothing of its own.
    expect(plain(A.screendraftShow({ comp_id: comp.id, session: SESSION, active_sessions: [] }))).toMatchObject({ shown: 0 });
    expect(plain(A.screendraftShow({ comp_id: comp.id, session: "s-2", active_sessions: [] }))).toMatchObject({ shown: 5 });
    expect(draftLayers().every((l: any) => l.enabled === true)).toBe(true);
  });

  it("a create that reuses hidden layers keeps their hidden_by_tool mark, so the running call's show still finds them", () => {
    const { comp, A, draftLayers } = drafted();
    hide(A, comp.id);
    const moved = [[100, 50], [300, 60], [310, 200], [90, 190]];
    const r = plain(A.screendraftCreate({ comp_id: comp.id, corners: moved, time: 2, expect: GUARD }));
    expect(r.created).toEqual([]);
    for (const l of draftLayers()) {
      expect(l.enabled).toBe(false);
      expect(String(l.comment)).toContain('"hidden_by_tool":{"at":1700000000000,"by":"s-1","was_locked":false}');
      expect(String(l.comment)).toContain('"time":2');
    }
    expect(show(A, comp.id)).toMatchObject({ shown: 5, failed: 0 });
    expect(draftLayers().every((l: any) => l.enabled === true && !String(l.comment).includes("hidden_by_tool"))).toBe(true);
    expect(comp.stack.find((x: any) => x.name === "Screen draft UL")!.transform("ADBE Position").value.slice(0, 2)).toEqual(moved[0]);
  });

  it("hide returns exactly the layers it switched off or took over, with their comp ids", () => {
    const { project, comp, A, draftLayers } = scene();
    const inner = project.addComp("Inner", 480, 270, 4);
    A.screendraftCreate({ comp_id: inner.id, corners: CORNERS, time: 0, expect: GUARD });
    comp.layers.add(inner);
    A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, expect: GUARD });
    // One of Main's own layers is switched off by the user: left alone, so not in the list.
    const off = comp.stack.find((x: any) => x.name === "Screen draft LL")!;
    off.enabled = false;
    const r = hide(A, comp.id);
    expect(r.hidden).toBe(9);
    expect(r.layers).toHaveLength(9);
    const ids = (c: any) => c.stack.filter(isDraft).map((l: any) => l.id).sort();
    expect(r.layers.filter((l: any) => l.comp_id === inner.id).map((l: any) => l.id).sort()).toEqual(ids(inner));
    expect(r.layers.filter((l: any) => l.comp_id === comp.id).map((l: any) => l.id).sort()).toEqual(ids(comp).filter((id: number) => id !== off.id));
    // A second hide of the same draft switches nothing and lists nothing; a takeover of a stale hide lists the layers.
    expect(hide(A, comp.id).layers).toEqual([]);
    expect(plain(A.screendraftHide({ comp_id: comp.id, session: "s-2", active_sessions: ["s-2"], at: 5 })).layers).toHaveLength(9);
    void draftLayers;
  });

  it("a draft in a precomp that a deleted temporary copy shared is switched on again by id", () => {
    const { project, comp, A, undo } = scene();
    const inner = project.addComp("Inner", 480, 270, 4);
    A.screendraftCreate({ comp_id: inner.id, corners: CORNERS, time: 0, expect: GUARD });
    comp.layers.add(inner);
    // The temporary copy of Main holds the same precomp layer: the draft in Inner is shared with the original.
    const copy = project.addComp("chroma-patchcheck-copy Main", 480, 270, 4);
    copy.layers.add(inner);
    const hidden = hide(A, copy.id);
    expect(hidden).toMatchObject({ found: 5, hidden: 5 });
    expect(inner.stack.filter(isDraft).every((l: any) => l.enabled === false)).toBe(true);
    copy.remove();
    // Without the list the show walks the copy, which is gone: nothing is shown (the old behaviour, kept for a stale repair).
    expect(show(A, copy.id)).toMatchObject({ missing: true, shown: 0 });
    expect(inner.stack.filter(isDraft).every((l: any) => l.enabled === false)).toBe(true);
    const begun = undo.begun;
    const r = show(A, copy.id, { layers: hidden.layers });
    expect(r).toMatchObject({ shown: 5, failed: 0, gone: 0 });
    expect(undo.begun - begun).toBe(1);
    expect(inner.stack.filter(isDraft).every((l: any) => l.enabled === true && !String(l.comment).includes("hidden_by_tool"))).toBe(true);
  });

  it("show by list skips (and counts) a layer or comp that is gone, and layers marked by another session", () => {
    const { project, comp, A, draftLayers } = drafted();
    const inner = project.addComp("Inner", 480, 270, 4);
    A.screendraftCreate({ comp_id: inner.id, corners: CORNERS, time: 0, expect: GUARD });
    comp.layers.add(inner);
    const hidden = hide(A, comp.id);
    expect(hidden.layers).toHaveLength(10);
    // One layer of Main is deleted by hand, and the whole of Inner is another session's after a takeover.
    comp.stack.find((x: any) => x.name === "Screen draft UL")!.remove();
    plain(A.screendraftHide({ comp_id: inner.id, session: "s-2", active_sessions: ["s-2"], at: 9 }));
    const ghost = { comp_id: 987654, id: 1 };
    const r = show(A, comp.id, { layers: [...hidden.layers, ghost] });
    expect(r).toMatchObject({ shown: 4, gone: 2, failed: 0 });
    expect(draftLayers().every((l: any) => l.enabled === true)).toBe(true);
    expect(inner.stack.filter(isDraft).every((l: any) => l.enabled === false)).toBe(true);
  });

  it("a layer that is on but still carries an old mark is marked anew and hidden", () => {
    const { comp, A, draftLayers } = drafted();
    hide(A, comp.id);
    const l = draftLayers()[0];
    l.enabled = true;
    const r = plain(A.screendraftHide({ comp_id: comp.id, session: "s-3", active_sessions: ["s-3"], at: 5 }));
    expect(r).toMatchObject({ hidden: 1, already: 0, stale: 4 });
    expect(String(l.comment).match(/hidden_by_tool/g)).toHaveLength(1);
    expect(l.enabled).toBe(false);
  });
});

describe("snapshotFrame and the screen draft", () => {
  const OUT = path.join(os.tmpdir(), `chroma-draft-hide-${process.pid}.png`);
  afterEach(() => fs.rmSync(OUT, { force: true }));

  it("renders what is in the comp: it neither switches draft layers nor opens an undo group (the server hides the draft once per call)", () => {
    const { comp, A, undo } = scene();
    A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, expect: GUARD });
    const seen: boolean[][] = [];
    comp.saveFrameToPng = (_t: number, file: any) => {
      seen.push(comp.stack.filter(isDraft).map((l: any) => l.enabled));
      fs.writeFileSync(file.fsName, "png");
    };
    const begun = undo.begun;
    const r = plain(A.snapshotFrame({ comp_id: comp.id, time: 0, scale: 0.5, output_path: OUT, hide_draft: true }));
    expect(seen).toEqual([[true, true, true, true, true]]);
    expect(undo.begun).toBe(begun);
    expect(r.draft_hidden).toBeUndefined();
  });
});
