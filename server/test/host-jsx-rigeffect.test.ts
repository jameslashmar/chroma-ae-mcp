/**
 * panel/host/ext/rigeffect.jsx runs for real under node:vm against the simulated AE DOM:
 * the pure expression rewrite, applying a preset to a layer (selection, stray solid, names),
 * converting loose Expression Controls into one custom effect, and the read-back.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  FakeFile,
  FakeGroup,
  FakeProject,
  FakeProperty,
  GUARD,
  KeyframeEase,
  KeyframeInterpolationType,
  PropertyValueType,
  loadHost,
  type FakeComp,
  type FakeLayer,
  type PresetDef,
} from "./support/fake-ae.js";

const MN = "Pseudo/@@TestEffect000000000001";
const FFX = "C:/fake/rig-effects/test.ffx";
const EFFECT = { name: "Custom Rig", match_name: MN };
const pmn = (i: number) => `${MN}-${String(i).padStart(4, "0")}`;

const PARAMS = {
  size: { index: 1, match_name: pmn(1), name: "Size", type: "slider", path: [] },
  turn: { index: 2, match_name: pmn(2), name: "Turn", type: "angle", path: [] },
  mode: { index: 3, match_name: pmn(3), name: "Mode", type: "popup", path: [] },
  on: { index: 4, match_name: pmn(4), name: "On", type: "checkbox", path: [] },
  tint: { index: 5, match_name: pmn(5), name: "Tint", type: "color", path: [] },
};

function presetDef(over: Partial<PresetDef> = {}): PresetDef {
  return {
    match_name: MN,
    instance_name: "Custom",
    params: [
      { name: "Size", match_name: pmn(1), type: PropertyValueType.OneD, value: 0 },
      { name: "Turn", match_name: pmn(2), type: PropertyValueType.OneD, value: 0 },
      { name: "Mode", match_name: pmn(3), type: PropertyValueType.OneD, value: 1 },
      { name: "On", match_name: pmn(4), type: PropertyValueType.OneD, value: 0 },
      { name: "Tint", match_name: pmn(5), type: PropertyValueType.COLOR, value: [1, 1, 1, 1] },
    ],
    ...over,
  };
}

const CONTROLS: Record<string, [string, number, unknown]> = {
  slider: ["ADBE Slider Control", PropertyValueType.OneD, 0],
  angle: ["ADBE Angle Control", PropertyValueType.OneD, 0],
  checkbox: ["ADBE Checkbox Control", PropertyValueType.OneD, 0],
  color: ["ADBE Color Control", PropertyValueType.COLOR, [1, 0, 0, 1]],
  dropdown: ["Pseudo/@@DropdownItems0000000", PropertyValueType.OneD, 1],
};

const effectsOf = (l: FakeLayer) => (l.group.property("ADBE Effect Parade") as FakeGroup).props;

/** An Expression Control on a layer, like AE's: one parameter and a Compositing Options group. */
function addControl(layer: FakeLayer, kind: string, name: string, value?: unknown) {
  const [mn, type, def] = CONTROLS[kind];
  const par = layer.group.property("ADBE Effect Parade") as FakeGroup;
  const leaf = new FakeProperty("Slider", `${mn}-0001`, type, value === undefined ? def : value);
  leaf.clock = () => layer.comp.time;
  Object.assign(leaf, { isDropdownEffect: kind === "dropdown", propertyParameters: kind === "dropdown" ? ["A", "B", "C"] : undefined });
  const g = new FakeGroup(name, mn, [leaf, new FakeGroup("Compositing Options", "ADBE Effect Built In Params", [])]);
  Object.defineProperty(g, "propertyIndex", { configurable: true, get: () => par.props.indexOf(g) + 1 });
  g.parentProperty = par;
  par.props.push(g);
  return leaf;
}

/** A plain effect that is not an Expression Control. */
function addBlur(layer: FakeLayer) {
  const par = layer.group.property("ADBE Effect Parade") as FakeGroup;
  const g = new FakeGroup("Blur", "ADBE Gaussian Blur 2", [new FakeProperty("Blurriness", "ADBE Gaussian Blur 2-0001", PropertyValueType.OneD, 0)]);
  Object.defineProperty(g, "propertyIndex", { configurable: true, get: () => par.props.indexOf(g) + 1 });
  g.parentProperty = par;
  par.props.push(g);
}

/** Gives every property an expression that errors when it names an effect that is not there. */
function armGroup(g: FakeGroup | FakeLayer["group"], owner: FakeLayer) {
  for (const p of g.props) {
    if (!(p instanceof FakeProperty)) {
      armGroup(p, owner);
      continue;
    }
    let expr = p.expression;
    Object.defineProperty(p, "expression", {
      configurable: true,
      get: () => expr,
      set: (v: string) => {
        expr = v;
        p.expressionEnabled = v !== "";
      },
    });
    Object.defineProperty(p, "expressionError", {
      configurable: true,
      get: () => {
        if (!expr) return "";
        for (const m of expr.matchAll(/(?:thisComp\.layer\("([^"]*)"\)\.)?effect\("([^"]*)"\)/g)) {
          const holder = m[1] ? owner.comp.stack.find((l) => l.name === m[1]) : owner;
          const par = holder?.group.property("ADBE Effect Parade") as FakeGroup | null | undefined;
          if (!par || !par.props.some((fx) => fx.name === m[2])) return `Effect named "${m[2]}" is missing or does not exist`;
        }
        return "";
      },
    });
  }
}
function armAll(project: FakeProject) {
  for (const it of project.all) for (const l of (it as FakeComp).stack ?? []) armGroup(l.group, l);
}

interface Scene {
  project: FakeProject;
  comp: FakeComp;
  other: FakeComp;
  A: Record<string, (a: unknown) => any>;
  G: Record<string, any>;
  undo: { begun: number; ended: number };
  holder: FakeLayer;
  box: FakeLayer;
  size: FakeProperty;
  turn: FakeProperty;
}

afterEach(() => FakeFile.virtual.clear());

function scene(): Scene {
  const project = new FakeProject();
  const comp = project.addComp("Main", 640, 360, 4);
  const other = project.addComp("Other", 640, 360, 4);
  const { A, G, undo } = loadHost(project, ["rigeffect.jsx"]);
  const box = comp.layers.addSolid([1, 1, 1], "Box", 100, 100, 1, 4) as FakeLayer;
  const holder = comp.layers.addSolid([1, 1, 1], "Holder", 200, 100, 1, 4) as FakeLayer;
  // Holder is layer 1 (index 1), Box layer 2.
  const size = addControl(holder, "slider", "Size", 10);
  const turn = addControl(holder, "angle", "Turn", 30);
  FakeFile.virtual.add(FFX);
  project.presets[FFX] = presetDef();
  return { project, comp, other, A: A as Scene["A"], G, undo, holder, box, size, turn };
}

const call = (s: Scene, fn: string, args: Record<string, unknown>) => JSON.parse(JSON.stringify(s.A[fn]({ comp_id: s.comp.id, expect: GUARD, ...args })));
const failure = (s: Scene, fn: string, args: Record<string, unknown>) => {
  try {
    s.A[fn]({ comp_id: s.comp.id, expect: GUARD, ...args });
  } catch (e) {
    const err = e as Error & { __kind?: string };
    return { kind: err.__kind, message: err.message };
  }
  throw new Error(`${fn} did not throw`);
};
const names = (l: FakeLayer) => effectsOf(l).map((e) => (e as FakeGroup).name);
const expr = (l: FakeLayer, ...path: string[]) => {
  let p: any = l;
  for (const k of path) p = p.property(k);
  return p as FakeProperty;
};

// ---------- the pure rewrite ----------

const HOLDER = { layer_id: 1, layer_index: 2, layer_name: "Holder", comp_name: "Main", comp_id: 10, comp_name_unique: true, layer_name_unique: true };
const OWN_OTHER = { layer_id: 2, layer_index: 3, layer_name: "Box", comp_name: "Main", comp_id: 10 };
const OTHER_COMP = { layer_id: 7, layer_index: 1, layer_name: "Z", comp_name: "Other", comp_id: 11 };

describe("rigEffectRewriteText", () => {
  const { A } = loadHost(new FakeProject(), ["rigeffect.jsx"]);
  const rw = (text: string, o: Record<string, unknown> = {}) =>
    JSON.parse(
      JSON.stringify(
        A.rigEffectRewriteText({ text, own: HOLDER, holder: HOLDER, effect_name: "Custom", map: { Size: "S" }, ...o })
      )
    );

  it("rewrites effect(\"Old\")(1) in every quote style, with white space, .param and a localised accessor", () => {
    expect(rw('effect("\x53ize")(1) * 2').text).toBe('effect("Custom")("S") * 2');
    expect(rw("effect('Size')(1)").text).toBe('effect("Custom")("S")');
    expect(rw("effect ( 'Size' )  (  1 )").text).toBe('effect("Custom")("S")');
    expect(rw('effect("\x53ize")("Schieberegler")').text).toBe('effect("Custom")("S")');
    expect(rw('effect("\x53ize").param(1)').text).toBe('effect("Custom")("S")');
    expect(rw('effect("\x53ize").param("Slider")').text).toBe('effect("Custom")("S")');
    expect(rw('thisLayer.effect("\x53ize")(1)').text).toBe('thisLayer.effect("Custom")("S")');
    const r = rw('effect("\x53ize")(1) + effect("Size")(1)');
    expect(r.changed).toBe(2);
    expect(r.text).toBe('effect("Custom")("S") + effect("Custom")("S")');
  });

  it("never builds a pattern from a name: regex characters, $1 and apostrophes", () => {
    const map = { "Size (px)": "S1", "a+b": "S2", $1: "S3", "[x]": "S4", "Bob's": "S5", "a.b": "S6" };
    const text = [
      'effect("Size (px)")(1)',
      'effect("a+b")(1)',
      'effect("$1")(1)',
      'effect("[x]")(1)',
      "effect('Bob\\'s')(1)",
      'effect("a.b")(1)',
      'effect("aXb")(1)',
    ].join(" + ");
    const r = rw(text, { map });
    expect(r.text).toBe(
      ['effect("Custom")("S1")', 'effect("Custom")("S2")', 'effect("Custom")("S3")', 'effect("Custom")("S4")', 'effect("Custom")("S5")', 'effect("Custom")("S6")', 'effect("aXb")(1)'].join(" + ")
    );
    expect(r.changed).toBe(6);
    // The new name may hold $1 as well.
    expect(rw('effect("\x53ize")(1)', { map: { Size: "$1 & $&" } }).text).toBe('effect("Custom")("$1 & $&")');
  });

  it("matches the whole name: Size is not Size 2", () => {
    const r = rw('effect("Size 2")(1) + effect("\x53ize")(1)');
    expect(r.text).toBe('effect("Size 2")(1) + effect("Custom")("S")');
    expect(r.changed).toBe(1);
  });

  it("leaves accessors other than 1, no accessor, .active and computed names, and reports them", () => {
    let r = rw('effect("\x53ize")(2)');
    expect(r.text).toBe('effect("\x53ize")(2)');
    expect(r.unresolved[0]).toMatchObject({ name: "Size" });
    expect(r.unresolved[0].reason).toMatch(/\(2\)/);
    r = rw('var e = effect("\x53ize"); e(1)');
    expect(r.changed).toBe(0);
    expect(r.unresolved).toHaveLength(1);
    r = rw('effect("\x53ize").active');
    expect(r.unresolved[0].reason).toMatch(/\.active/);
    r = rw("effect(name)(1)");
    expect(r.unresolved[0].name).toBeNull();
    r = rw('effect("\x53ize")(i)');
    expect(r.changed).toBe(0);
    expect(r.unresolved).toHaveLength(1);
  });

  it("ignores comments, strings and other layers' own effects", () => {
    expect(rw('// effect("\x53ize")(1)\n1').changed).toBe(0);
    expect(rw('/* effect("\x53ize")(1) */ 1').changed).toBe(0);
    expect(rw("\"effect(\\\"Size\\\")(1)\"").changed).toBe(0);
    // On another layer a bare effect() is that layer's own.
    expect(rw('effect("\x53ize")(1)', { own: OWN_OTHER }).changed).toBe(0);
    expect(rw('thisLayer.effect("\x53ize")(1)', { own: OWN_OTHER }).changed).toBe(0);
    expect(rw('effect("\x53ize")(1)', { own: OWN_OTHER }).unresolved).toEqual([]);
  });

  it("follows layer references: thisComp.layer, layer(), comp(), index, variables", () => {
    const on = (t: string, o: Record<string, unknown> = {}) => rw(t, { own: OWN_OTHER, ...o });
    expect(on('thisComp.layer("Holder").effect("\x53ize")(1)').text).toBe('thisComp.layer("Holder").effect("Custom")("S")');
    expect(on('layer("Holder").effect("\x53ize")(1)').text).toBe('layer("Holder").effect("Custom")("S")');
    expect(on('thisComp . layer ( "Holder" ) . effect ( "Size" ) ( 1 )').changed).toBe(1);
    expect(on('thisComp.layer("Nobody").effect("\x53ize")(1)').changed).toBe(0);
    expect(on("thisComp.layer(2).effect(\"Size\")(1)").changed).toBe(1);
    expect(on('thisComp.layer(5).effect("\x53ize")(1)').changed).toBe(0);
    // From another comp.
    expect(rw('comp("Main").layer("Holder").effect("\x53ize")(1)', { own: OTHER_COMP }).text).toBe('comp("Main").layer("Holder").effect("Custom")("S")');
    expect(rw('thisComp.layer("Holder").effect("\x53ize")(1)', { own: OTHER_COMP }).changed).toBe(0);
    expect(rw('comp("Other").layer("Holder").effect("\x53ize")(1)', { own: OTHER_COMP }).changed).toBe(0);
    expect(rw('comp("Main").layer("Holder").effect("\x53ize")(1)', { own: OWN_OTHER }).changed).toBe(1);
    // Variables: once resolves, twice does not.
    let r = on('var h = thisComp.layer("Holder");\nh.effect("\x53ize")(1)');
    expect(r.text).toBe('var h = thisComp.layer("Holder");\nh.effect("Custom")("S")');
    r = on('var h = thisComp.layer("Holder");\nh = thisComp.layer("Box");\nh.effect("\x53ize")(1)');
    expect(r.changed).toBe(0);
    expect(r.unresolved[0].reason).toMatch(/more than once/);
    r = on('var c = comp("Main");\nc.layer("Holder").effect("\x53ize")(1)');
    expect(r.changed).toBe(1);
    r = on('var h = cond ? thisComp.layer("Holder") : thisLayer;\nh.effect("\x53ize")(1)');
    expect(r.changed).toBe(0);
    expect(r.unresolved).toHaveLength(1);
    // A receiver that is computed cannot be told.
    r = on("thisComp.layer(index + 1).effect(\"Size\")(1)");
    expect(r.changed).toBe(0);
    expect(r.unresolved).toHaveLength(1);
  });

  it("reports duplicate layer or comp names as unresolved", () => {
    let r = rw('thisComp.layer("Holder").effect("\x53ize")(1)', { own: OWN_OTHER, holder: { ...HOLDER, layer_name_unique: false } });
    expect(r.changed).toBe(0);
    expect(r.unresolved).toHaveLength(1);
    r = rw('comp("Main").layer("Holder").effect("\x53ize")(1)', { own: OTHER_COMP, holder: { ...HOLDER, comp_name_unique: false } });
    expect(r.changed).toBe(0);
    expect(r.unresolved).toHaveLength(1);
    // Without ids the comp is told by name.
    const noIds = { ...HOLDER, comp_id: undefined };
    r = rw('thisComp.layer("Holder").effect("\x53ize")(1)', { own: { ...OWN_OTHER, comp_id: undefined }, holder: noIds });
    expect(r.changed).toBe(1);
    r = rw('thisComp.layer("Holder").effect("\x53ize")(1)', { own: { ...OTHER_COMP, comp_id: undefined }, holder: noIds });
    expect(r.changed).toBe(0);
  });

  it("handles effect(N): a converted index is rewritten, others are reported", () => {
    const o = { by_index: { "3": "S3" }, map: { Size: "S" } };
    let r = rw("effect(3)(1)", o);
    expect(r.text).toBe('effect("Custom")("S3")');
    expect(r.index_refs[0]).toMatchObject({ index: 3, rewritten: true, certain: true, converted: true });
    r = rw("effect(4)(1)", o);
    expect(r.text).toBe("effect(4)(1)");
    expect(r.index_refs[0]).toMatchObject({ index: 4, rewritten: false, converted: false });
    r = rw("effect(3)", o);
    expect(r.changed).toBe(0);
    expect(r.unresolved).toHaveLength(1);
    r = rw("thisComp.layer(2).effect(3)(1)", { ...o, own: OWN_OTHER });
    expect(r.changed).toBe(1);
    r = rw("effect(3)(1)", { ...o, own: OWN_OTHER });
    expect(r.index_refs).toEqual([]);
  });

  it("tells layers apart by comp as well as id: ids repeat across comps", () => {
    const sameIdOtherComp = { ...OTHER_COMP, layer_id: HOLDER.layer_id };
    expect(rw('effect("\x53ize")(1)', { own: sameIdOtherComp }).changed).toBe(0);
    expect(rw('thisLayer.effect("\x53ize")(1)', { own: sameIdOtherComp }).changed).toBe(0);
    expect(rw('thisLayer("Effects")("Size")(1)', { own: sameIdOtherComp }).unresolved).toEqual([]);
    // Without comp ids the comp name decides.
    expect(rw('effect("\x53ize")(1)', { own: { ...sameIdOtherComp, comp_id: undefined }, holder: { ...HOLDER, comp_id: undefined } }).changed).toBe(0);
    expect(rw('effect("\x53ize")(1)', { own: { ...HOLDER, comp_id: undefined }, holder: { ...HOLDER, comp_id: undefined } }).changed).toBe(1);
  });

  it("reads a slash after ++ or -- as a division, not a regex", () => {
    expect(rw('i++ / 2; effect("\x53ize")(1)').changed).toBe(1);
    expect(rw('var a = i-- / 2; var b = effect("\x53ize")(1) / 3').text).toBe('var a = i-- / 2; var b = effect("Custom")("S") / 3');
    // A real regex still hides what is inside it.
    expect(rw('x.replace(/effect("\x53ize")(1)/, "")').changed).toBe(0);
  });

  it("reports a control read inside a template string", () => {
    const r = rw('`${effect("\x53ize")(1)} px`');
    expect(r.changed).toBe(0);
    expect(r.unresolved[0]).toMatchObject({ name: "Size", reason: expect.stringMatching(/template string/) });
    expect(rw("`Size: ${x}`").unresolved).toEqual([]);
  });

  it("takes any control name, hasOwnProperty and toString included", () => {
    const r = rw('effect("hasOwnProperty")(1) + effect("toString")(1) + effect("constructor")(1)', { map: { hasOwnProperty: "A", toString: "B" } });
    expect(r.text).toBe('effect("Custom")("A") + effect("Custom")("B") + effect("constructor")(1)');
    // Escapes in the expression's string are decoded: \x53 is S; \x5g is no escape.
    expect(rw(String.raw`effect("\x53ize")(1)`).changed).toBe(1);
    expect(rw(String.raw`effect("\x5gize")(1)`).changed).toBe(0);
  });

  it("reports a control named through another lookup", () => {
    const r = rw('thisLayer("Effects")("Size")(1)');
    expect(r.changed).toBe(0);
    expect(r.unresolved[0]).toMatchObject({ name: "Size" });
    // The accessor of an unrelated effect() that happens to equal a name is not a lookup.
    expect(rw('effect("Blur")("Size")').unresolved).toEqual([]);
  });
});

// ---------- inspect ----------

describe("rigEffectInspect", () => {
  it("lists the effects with kind, value, keys and expression, and changes nothing", () => {
    const s = scene();
    addControl(s.holder, "dropdown", "Mode", 2);
    addBlur(s.holder);
    addControl(s.holder, "checkbox", "On", 1);
    s.size.setValueAtTime(0, 5);
    s.size.setValueAtTime(1, 25);
    s.turn.expression = "time";
    s.turn.expressionEnabled = true;
    s.comp.time = 0.5;
    const before = JSON.stringify([s.comp.time, s.holder.selected]);
    const r = call(s, "rigEffectInspect", { layer: { name: "Holder" } });
    expect(r.comp).toMatchObject({ id: s.comp.id, name: "Main", num_layers: 2 });
    expect(r.layer).toMatchObject({ id: s.holder.id, name: "Holder", locked: false, width: 200, height: 100 });
    expect(r.effects.map((e: any) => [e.index, e.name, e.kind])).toEqual([
      [1, "Size", "slider"],
      [2, "Turn", "angle"],
      [3, "Mode", "dropdown"],
      [4, "Blur", null],
      [5, "On", "checkbox"],
    ]);
    expect(r.effects[0]).toMatchObject({ num_keys: 2, value: 15, key_min: 5, key_max: 25 });
    expect(r.effects[1]).toMatchObject({ expression: "time", expression_enabled: true, value: 30 });
    expect(r.effects[2]).toMatchObject({ items: ["A", "B", "C"], value: 2 });
    expect(r.effects[3].value).toBeUndefined();
    expect(JSON.stringify([s.comp.time, s.holder.selected])).toBe(before);
    expect(s.undo.begun).toBe(0);
  });
});

// ---------- apply ----------

describe("rigEffectApply", () => {
  const args = (over: Record<string, unknown> = {}) => ({ layer: { name: "Holder" }, ffx_path: FFX, effect: EFFECT, params: Object.values(PARAMS), ...over });

  it("applies the preset to the target alone, names the effect and restores the selection", () => {
    const s = scene();
    s.box.selected = true;
    const r = call(s, "rigEffectApply", args());
    expect(r.effect).toMatchObject({ index: 3, name: "Custom Rig", match_name: MN });
    expect(r.params_found).toBe(5);
    expect(r.param_mismatches).toEqual([]);
    expect(r.layers_added).toBe(0);
    expect(r.selection_restored).toBe(true);
    expect(names(s.holder)).toEqual(["Size", "Turn", "Custom Rig"]);
    expect(names(s.box)).toEqual([]);
    expect(s.box.selected).toBe(true);
    expect(s.holder.selected).toBe(false);
    expect(s.undo).toEqual({ begun: 1, ended: 1 });
    expect(s.comp.numLayers).toBe(2);
  });

  it("removes a stray solid and its source when the preset made one", () => {
    const s = scene();
    const proto = Object.getPrototypeOf(s.holder);
    const orig = proto.applyPreset;
    s.holder.applyPreset = function (this: FakeLayer, f: FakeFile) {
      s.comp.layers.addSolid([0, 0, 0], "Stray Solid", 50, 50, 1);
      orig.call(this, f);
    };
    const footageBefore = s.project.all.length;
    const r = call(s, "rigEffectApply", args());
    expect(r.layers_added).toBe(1);
    expect(r.stray_layers_removed[0]).toMatchObject({ name: "Stray Solid", source_removed: true });
    expect(s.comp.numLayers).toBe(2);
    expect(s.project.all.length).toBe(footageBefore);
  });

  it("refuses before the undo group: taken name, taken match name, locked, no effects, missing or wrong file", () => {
    const s = scene();
    expect(failure(s, "rigEffectApply", args({ effect: { name: "Size", match_name: MN } })).message).toMatch(/already has an effect named/);
    s.holder.locked = true;
    expect(failure(s, "rigEffectApply", args()).message).toMatch(/locked/);
    s.holder.locked = false;
    expect(failure(s, "rigEffectApply", args({ ffx_path: "C:/fake/missing.ffx" })).message).toMatch(/No preset file/);
    expect(failure(s, "rigEffectApply", args({ ffx_path: "C:/fake/x.txt" })).message).toMatch(/\.ffx/);
    expect(failure(s, "rigEffectApply", args({ effect: { name: "Has \"quote", match_name: MN } })).kind).toBe("bad_args");
    expect(failure(s, "rigEffectApply", { ...args(), expect: { project_path: "other.aep" } }).kind).toBe("guard");
    s.holder.group.props = s.holder.group.props.filter((p) => p.matchName !== "ADBE Effect Parade");
    expect(failure(s, "rigEffectApply", args()).message).toMatch(/can't hold effects/);
    expect(s.undo.begun).toBe(0);
    call(s, "rigEffectApply", args({ layer: { name: "Box" } }));
    expect(failure(s, "rigEffectApply", args({ layer: { name: "Box" }, effect: { name: "Other Name", match_name: MN } })).message).toMatch(/match name/);
  });

  it("sets the instance name AE gave, and reports index mismatches", () => {
    const s = scene();
    s.project.presets[FFX] = presetDef({ instance_name: "Something Else", index_offset: 1 });
    const r = call(s, "rigEffectApply", args());
    expect(r.effect.name).toBe("Custom Rig");
    expect(r.name_set).toBe(true);
    expect(r.params_found).toBe(5);
    expect(r.param_mismatches).toHaveLength(5);
    expect(r.param_mismatches[0].problem).toMatch(/property index is 2/);
  });

  it("points a this-layer layer control at the layer, which AE leaves at None", () => {
    const s = scene();
    s.project.presets[FFX] = presetDef({
      params: [...presetDef().params, { name: "Target", match_name: pmn(6), type: PropertyValueType.LAYER_INDEX, value: 0 }, { name: "Other", match_name: pmn(7), type: PropertyValueType.LAYER_INDEX, value: 0 }],
    });
    const target = { index: 6, match_name: pmn(6), name: "Target", type: "layer", path: [], self: true };
    const other = { index: 7, match_name: pmn(7), name: "Other", type: "layer", path: [] };
    const r = call(s, "rigEffectApply", args({ params: [...Object.values(PARAMS), target, other] }));
    expect(r.self_set).toBe(1);
    expect(r.param_mismatches).toEqual([]);
    const fx = effectsOf(s.holder)[2] as FakeGroup;
    expect((fx.property(pmn(6)) as FakeProperty).staticValue).toBe(s.holder.index);
    expect((fx.property(pmn(7)) as FakeProperty).staticValue).toBe(0);
    // Inside the one undo group.
    expect(s.undo).toEqual({ begun: 1, ended: 1 });
  });

  it("finds the new effect wherever AE puts it, and moves it last", () => {
    const s = scene();
    s.project.presets[FFX] = presetDef({ insert_at: 1 });
    const r = call(s, "rigEffectApply", args());
    expect(names(s.holder)).toEqual(["Size", "Turn", "Custom Rig"]);
    expect(r).toMatchObject({ effect: { index: 3, name: "Custom Rig" }, moved_last: true });
    // And takes back only what it added, wherever that is.
    const t = scene();
    t.project.presets[FFX] = presetDef({ insert_at: 1, match_name: "Pseudo/@@SomethingElse0000000000" });
    expect(failure(t, "rigEffectApply", args()).message).toMatch(/not the one effect/);
    expect(names(t.holder)).toEqual(["Size", "Turn"]);
  });

  it("takes back what it added when AE adds the wrong effect", () => {
    const s = scene();
    s.project.presets[FFX] = presetDef({ match_name: "Pseudo/@@SomethingElse0000000000" });
    expect(failure(s, "rigEffectApply", args()).message).toMatch(/not the one effect/);
    expect(names(s.holder)).toEqual(["Size", "Turn"]);
    s.project.presets[FFX] = presetDef({ extra_effects: 1 });
    expect(failure(s, "rigEffectApply", args()).message).toMatch(/added 2 effect/);
    expect(names(s.holder)).toEqual(["Size", "Turn"]);
    s.project.presets = {};
    expect(failure(s, "rigEffectApply", args()).kind).toBe("apply_failed");
    expect(s.holder.selected).toBe(false);
  });
});

// ---------- convert ----------

function convertScene() {
  const s = scene();
  addControl(s.holder, "dropdown", "Mode", 2);
  addBlur(s.holder);
  addControl(s.holder, "checkbox", "On", 1);
  addControl(s.holder, "color", "Tint", [0.1, 0.2, 0.3, 1]);
  // Size: keyframes with ease and a roving-free setup.
  s.size.setValueAtTime(0, 10);
  s.size.setValueAtTime(1, 50);
  s.size.setValueAtTime(2, 20);
  s.size.setInterpolationTypeAtKey(1, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);
  s.size.setTemporalEaseAtKey(1, [new KeyframeEase(0, 70)], [new KeyframeEase(5, 30)]);
  s.size.setInterpolationTypeAtKey(2, KeyframeInterpolationType.HOLD, KeyframeInterpolationType.LINEAR);
  s.size.setTemporalContinuousAtKey(1, true);
  // Turn reads Size.
  s.turn.expression = 'effect("\x53ize")(1) / 2';
  // References: Holder's own opacity, Box through the layer name and by index, an unresolved accessor, an error before.
  expr(s.holder, "ADBE Transform Group", "ADBE Opacity").expression = 'effect("\x53ize")(1) * 2';
  const boxPos = expr(s.box, "ADBE Transform Group", "ADBE Rotate Z");
  boxPos.expression = 'thisComp.layer("Holder").effect("\x53ize")(1) + thisComp.layer("Holder").effect("Gone")(1)';
  expr(s.box, "ADBE Transform Group", "ADBE Opacity").expression = 'thisComp.layer("Holder").effect("\x53ize")(2)';
  expr(s.box, "ADBE Transform Group", "ADBE Scale").expression = 'thisComp.layer("Holder").effect(9)(1) + thisComp.layer("Holder").effect(3)(1)';
  armAll(s.project);
  const plan = [
    { from: "Size", param: PARAMS.size },
    { from: "Turn", param: PARAMS.turn },
    { from: "Mode", param: PARAMS.mode },
    { from: "On", param: PARAMS.on },
    { from: "Tint", param: PARAMS.tint },
  ];
  return { s, args: { layer: { name: "Holder" }, effect: EFFECT, sources: plan, ffx_path: FFX } };
}

describe("rigEffectConvertPlan", () => {
  it("says what would change and changes nothing", () => {
    const { s, args } = convertScene();
    const before = JSON.stringify([names(s.holder), expr(s.box, "ADBE Transform Group", "ADBE Rotate Z").expression, s.undo]);
    const p = call(s, "rigEffectConvertPlan", args);
    expect(p.ok).toBe(true);
    expect(p.sources.map((x: any) => [x.from, x.kind, x.num_keys])).toEqual([
      ["Size", "slider", 3],
      ["Turn", "angle", 0],
      ["Mode", "dropdown", 0],
      ["On", "checkbox", 0],
      ["Tint", "color", 0],
    ]);
    expect(p.sources[1].expression_new).toBe('effect("Custom Rig")("Size") / 2');
    expect(p.references.map((r: any) => r.path).sort()).toEqual(["Transform > Opacity", "Transform > Rotation", "Transform > Scale"]);
    expect(p.references_count).toBe(3);
    const rot = p.references.find((r: any) => r.layer_name === "Box" && r.path === "Transform > Rotation");
    expect(rot.after).toBe('thisComp.layer("Holder").effect("Custom Rig")("Size") + thisComp.layer("Holder").effect("Gone")(1)');
    expect(rot.error_before).toMatch(/Gone/);
    expect(p.unresolved.map((u: any) => u.name)).toEqual(["Size"]);
    // effect(9) is no effect at all: reported, not refused.
    expect(p.index_refs.find((r: any) => r.index === 9)).toMatchObject({ certain: true, converted: false, exists: false, shifts: false });
    expect(p.warnings.join(" ")).toMatch(/has no effect 9/);
    expect(JSON.stringify([names(s.holder), expr(s.box, "ADBE Transform Group", "ADBE Rotate Z").expression, s.undo])).toBe(before);
    expect(p.scope).toBe("project");
  });

  it("lists every refusal: types, not a control, duplicates, missing, locked", () => {
    const { s, args } = convertScene();
    s.holder.locked = true;
    const bad = {
      ...args,
      sources: [
        { from: "Size", param: PARAMS.mode },
        { from: "Blur", param: PARAMS.turn },
        { from: "Nope", param: PARAMS.on },
        { from: "Turn", param: PARAMS.size },
        { from: "Turn", param: PARAMS.turn },
      ],
    };
    const p = call(s, "rigEffectConvertPlan", bad);
    expect(p.ok).toBe(false);
    const codes = p.refusals.map((r: any) => r.code);
    expect(codes).toEqual(expect.arrayContaining(["locked", "type_mismatch", "not_control", "no_control", "duplicate"]));
    s.holder.locked = false;
    addControl(s.holder, "slider", "Size", 1);
    expect(call(s, "rigEffectConvertPlan", args).refusals.map((r: any) => r.code)).toContain("ambiguous");
  });

  it("refuses when the search for expressions stops early; scope comp gets through", () => {
    const { s, args } = convertScene();
    for (let i = 0; i < 501; i++) s.other.layers.addSolid([1, 1, 1], `S${i}`, 10, 10, 1, 4);
    const p = call(s, "rigEffectConvertPlan", args);
    expect(p.ok).toBe(false);
    expect(p.refusals.find((r: any) => r.code === "scan_incomplete").message).toMatch(/reached its limits.*scope: "comp"/);
    expect(failure(s, "rigEffectConvert", args).kind).toBe("bad_args");
    expect(s.undo.begun).toBe(0);
    expect(names(s.holder)).toContain("Size");
    // The holder's own comp is scanned first, so scope comp has everything it needs.
    const inComp = call(s, "rigEffectConvertPlan", { ...args, scope: "comp" });
    expect(inComp.ok).toBe(true);
    expect(inComp.references_count).toBe(3);
  });

  it("stops a scan that runs out of time, and refuses", () => {
    const { s, args } = convertScene();
    for (let i = 0; i < 20; i++) s.other.layers.addSolid([1, 1, 1], `S${i}`, 10, 10, 1, 4);
    let t = 0;
    s.G.Date = function () {
      t += 100000;
      return { getTime: () => t };
    };
    const p = call(s, "rigEffectConvertPlan", args);
    expect(p.refusals.find((r: any) => r.code === "scan_incomplete").message).toMatch(/ran out of time \(45 s\)/);
  });

  it("refuses while an expression reads another effect of the layer by an index that will move", () => {
    const { s, args } = convertScene();
    const pos = expr(s.box, "ADBE Transform Group", "ADBE Position");
    pos.expression = 'thisComp.layer("Holder").effect(4)("Blurriness")';
    const p = call(s, "rigEffectConvertPlan", args);
    expect(p.ok).toBe(false);
    expect(p.refusals.find((r: any) => r.code === "index_shift").message).toMatch(/"Box" \(Transform > Position\) reads effect\(4\), "Blur", which becomes effect\(1\)/);
    expect(failure(s, "rigEffectConvert", args).kind).toBe("bad_args");
    expect(s.undo.begun).toBe(0);
    // Read by name, it goes through.
    pos.expression = 'thisComp.layer("Holder").effect("Blur")("Blurriness")';
    expect(call(s, "rigEffectConvertPlan", args).ok).toBe(true);
  });

  it("checks the target guard when it is given one", () => {
    const { s, args } = convertScene();
    expect(failure(s, "rigEffectConvertPlan", { ...args, expect: { project_path: "x.aep" } }).kind).toBe("guard");
  });

  it("refuses values that are not finite numbers of the right size", () => {
    const { s, args } = convertScene();
    s.size.keys[1].value = Number.NaN;
    expect(call(s, "rigEffectConvertPlan", args).refusals.map((r: any) => r.code)).toContain("bad_value");
    expect(failure(s, "rigEffectConvert", args).kind).toBe("bad_args");
    expect(s.undo.begun).toBe(0);
  });
});

describe("rigEffectConvert", () => {
  it("builds the effect, moves values, keys and expressions, rewrites references and removes the old controls", () => {
    const { s, args } = convertScene();
    const r = call(s, "rigEffectConvert", args);
    expect(s.undo).toEqual({ begun: 1, ended: 1 });
    expect(names(s.holder)).toEqual(["Blur", "Custom Rig"]);
    expect(r.effect).toMatchObject({ index: 2, name: "Custom Rig", match_name: MN });
    expect(r.removed).toEqual(["Tint", "On", "Mode", "Turn", "Size"]);
    expect(r.converted.map((c: any) => [c.from, c.to, c.index, c.keys_copied])).toEqual([
      ["Size", "Size", 1, 3],
      ["Turn", "Turn", 2, 0],
      ["Mode", "Mode", 3, 0],
      ["On", "On", 4, 0],
      ["Tint", "Tint", 5, 0],
    ]);
    expect(r.converted[1].expression_set).toBe('effect("Custom Rig")("Size") / 2');
    expect(r.keys_copied).toBe(3);
    expect(r.layers_added).toBe(0);
    expect(r.rewrite_failures).toEqual([]);
    expect(r.references_rewritten).toBe(3);
    expect(r.unresolved.map((u: any) => [u.layer_name, u.name])).toEqual([["Box", "Size"]]);
    expect(r.index_refs.find((x: any) => x.index === 9).exists).toBe(false);
    // The new parameters.
    const fx = effectsOf(s.holder)[1] as FakeGroup;
    const prop = (i: number) => fx.property(pmn(i)) as FakeProperty;
    expect(prop(1).keys.map((k) => [k.time, k.value])).toEqual([[0, 10], [1, 50], [2, 20]]);
    expect(prop(1).keys[0]).toMatchObject({ inI: KeyframeInterpolationType.BEZIER, outI: KeyframeInterpolationType.BEZIER, tc: true });
    expect(prop(1).keys[0].inEase[0]).toMatchObject({ speed: 0, influence: 70 });
    expect(prop(1).keys[0].outEase[0]).toMatchObject({ speed: 5, influence: 30 });
    expect(prop(1).keys[1]).toMatchObject({ inI: KeyframeInterpolationType.HOLD, outI: KeyframeInterpolationType.LINEAR });
    expect(prop(2).expression).toBe('effect("Custom Rig")("Size") / 2');
    expect(prop(2).staticValue).toBe(30);
    expect(prop(3).staticValue).toBe(2);
    expect(prop(4).staticValue).toBe(1);
    expect(prop(5).staticValue).toEqual([0.1, 0.2, 0.3, 1]);
    // The expressions.
    expect(expr(s.holder, "ADBE Transform Group", "ADBE Opacity").expression).toBe('effect("Custom Rig")("Size") * 2');
    expect(expr(s.box, "ADBE Transform Group", "ADBE Rotate Z").expression).toBe('thisComp.layer("Holder").effect("Custom Rig")("Size") + thisComp.layer("Holder").effect("Gone")(1)');
    expect(expr(s.box, "ADBE Transform Group", "ADBE Opacity").expression).toBe('thisComp.layer("Holder").effect("\x53ize")(2)');
    expect(expr(s.box, "ADBE Transform Group", "ADBE Scale").expression).toBe('thisComp.layer("Holder").effect(9)(1) + thisComp.layer("Holder").effect("Custom Rig")("Mode")');
    const rot = r.touched.find((t: any) => t.layer_name === "Box" && t.path.includes("ADBE Rotate Z"));
    expect(rot.error_before).toMatch(/Gone/);
    expect(rot.path).toEqual(["ADBE Transform Group", "ADBE Rotate Z"]);
    expect(r.touched.every((t: any) => Array.isArray(t.index_path))).toBe(true);
    // Read back in its own call.
    armAll(s.project);
    const st = call(s, "rigEffectState", {
      layer: { name: "Holder" },
      effect: { match_name: MN },
      params: Object.values(PARAMS),
      touched: r.touched,
      scan_names: ["Size", "Turn", "Mode", "On", "Tint"],
    });
    expect(st.comp).toMatchObject({ name: "Main", num_layers: 2 });
    expect(st.layer_effects.map((e: any) => e.name)).toEqual(["Blur", "Custom Rig"]);
    expect(st.effect).toMatchObject({ found: true, count: 1, index: 2, name: "Custom Rig" });
    expect(st.effect.params.map((p: any) => [p.name, p.found, p.num_keys])).toEqual([
      ["Size", true, 3],
      ["Turn", true, 0],
      ["Mode", true, 0],
      ["On", true, 0],
      ["Tint", true, 0],
    ]);
    expect(st.effect.params[1].error).toBeNull();
    expect(st.touched.map((t: any) => t.found)).toEqual(r.touched.map(() => true));
    const errs = st.touched.filter((t: any) => t.error);
    expect(errs).toHaveLength(1);
    expect(errs[0].error).toMatch(/Gone/);
    // Box still names Size in an unresolved expression (accessor 2): the read-back finds it.
    expect(st.stale_refs.map((x: any) => x.layer_name)).toEqual(["Box"]);
  });

  it("copies the value under an expression, not the expression's result", () => {
    const { s, args } = convertScene();
    // Turn shows 5 through its expression; the value under it is 30.
    Object.defineProperty(s.turn, "value", { configurable: true, get: () => 5 });
    s.turn.valueAtTime = (_t: number, pre: boolean) => (pre ? 30 : 5);
    call(s, "rigEffectConvert", args);
    const fx = effectsOf(s.holder)[1] as FakeGroup;
    expect((fx.property(pmn(2)) as FakeProperty).staticValue).toBe(30);
  });

  it("gives the read-back the index path an effect below the old controls has once they are gone", () => {
    const { s, args } = convertScene();
    // Blur (effect 4, below Size, Turn and Mode) reads Size: after the convert it is effect 1.
    const blurriness = (effectsOf(s.holder)[3] as FakeGroup).property("ADBE Gaussian Blur 2-0001") as FakeProperty;
    blurriness.expression = 'effect("\x53ize")(1) / 4';
    const r = call(s, "rigEffectConvert", args);
    expect(blurriness.expression).toBe('effect("Custom Rig")("Size") / 4');
    const t = r.touched.find((x: any) => x.path[0] === "ADBE Effect Parade");
    expect(t.path).toEqual(["ADBE Effect Parade", "ADBE Gaussian Blur 2", "ADBE Gaussian Blur 2-0001"]);
    expect(t.index_path.slice(1)).toEqual([1, 1]);
    armAll(s.project);
    const st = call(s, "rigEffectState", { layer: { name: "Holder" }, effect: { match_name: MN }, params: Object.values(PARAMS), touched: r.touched, scan_names: [] });
    expect(st.touched.map((x: any) => x.found)).toEqual(r.touched.map(() => true));
  });

  it("rewrites in other comps, and scope comp leaves them and says so", () => {
    const { s, args } = convertScene();
    const z = s.other.layers.addSolid([1, 1, 1], "Z", 10, 10, 1, 4) as FakeLayer;
    expr(z, "ADBE Transform Group", "ADBE Opacity").expression = 'comp("Main").layer("Holder").effect("\x53ize")(1)';
    expr(z, "ADBE Transform Group", "ADBE Rotate Z").expression = 'thisComp.layer("Holder").effect("\x53ize")(1)';
    armAll(s.project);
    const plan = call(s, "rigEffectConvertPlan", { ...args, scope: "comp" });
    expect(plan.warnings.join(" ")).toMatch(/other comps/);
    expect(plan.references.map((r: any) => r.comp_name)).not.toContain("Other");
    const r = call(s, "rigEffectConvert", args);
    expect(r.touched.map((t: any) => t.layer_name)).toContain("Z");
    expect(expr(z, "ADBE Transform Group", "ADBE Opacity").expression).toBe('comp("Main").layer("Holder").effect("Custom Rig")("Size")');
    expect(expr(z, "ADBE Transform Group", "ADBE Rotate Z").expression).toBe('thisComp.layer("Holder").effect("\x53ize")(1)');
  });

  it("keeps a disabled expression disabled and rewrites text properties and masks", () => {
    const { s, args } = convertScene();
    const t = s.comp.layers.addText("Hi") as FakeLayer;
    const src = expr(t, "ADBE Text Properties", "ADBE Text Document");
    src.expression = 'thisComp.layer("Holder").effect("\x53ize")(1).toString()';
    const off = expr(s.box, "ADBE Transform Group", "ADBE Anchor Point");
    off.expression = 'thisComp.layer("Holder").effect("Tint")(1)';
    armAll(s.project);
    off.expressionEnabled = false;
    call(s, "rigEffectConvert", args);
    expect(src.expression).toBe('thisComp.layer("Holder").effect("Custom Rig")("Size").toString()');
    expect(off.expression).toBe('thisComp.layer("Holder").effect("Custom Rig")("Tint")');
    expect(off.expressionEnabled).toBe(false);
  });

  it("refuses before changing anything", () => {
    const { s, args } = convertScene();
    expect(failure(s, "rigEffectConvert", { ...args, ffx_path: "C:/fake/missing.ffx" }).message).toMatch(/No preset file/);
    expect(failure(s, "rigEffectConvert", { ...args, effect: { name: "Size", match_name: MN } }).message).toMatch(/already has an effect named/);
    expect(failure(s, "rigEffectConvert", { ...args, sources: [{ from: "Size", param: PARAMS.mode }] }).message).toMatch(/can only become a slider/);
    expect(failure(s, "rigEffectConvert", { ...args, expect: { project_path: "x.aep" } }).kind).toBe("guard");
    expect(s.undo.begun).toBe(0);
    expect(names(s.holder)).toContain("Size");
  });

  it("rolls back the new effect and the expressions when a source parameter is missing", () => {
    const { s, args } = convertScene();
    s.project.presets[FFX] = presetDef({ params: presetDef().params.slice(0, 3) });
    const e = failure(s, "rigEffectConvert", args);
    expect(e.message).toMatch(/no parameter/);
    expect(e.message).toMatch(/rolled back/);
    expect(names(s.holder)).toEqual(["Size", "Turn", "Mode", "Blur", "On", "Tint"]);
    expect(expr(s.holder, "ADBE Transform Group", "ADBE Opacity").expression).toBe('effect("\x53ize")(1) * 2');
  });

  it("drops keys the new parameter cannot hold, with a warning", () => {
    const { s, args } = convertScene();
    const def = presetDef();
    def.params[0].can_vary = false;
    s.project.presets[FFX] = def;
    const r = call(s, "rigEffectConvert", args);
    expect(r.converted[0]).toMatchObject({ keys_copied: 0, keys_dropped: 3 });
    expect(r.warnings.join(" ")).toMatch(/cannot be keyframed/);
    expect(((effectsOf(s.holder)[1] as FakeGroup).property(pmn(1)) as FakeProperty).staticValue).toBe(10);
  });
});

// ---------- read ----------

describe("rigEffectRead", () => {
  it("reads an applied effect by name or index, with its parameters", () => {
    const s = scene();
    call(s, "rigEffectApply", { layer: { name: "Holder" }, ffx_path: FFX, effect: EFFECT, params: Object.values(PARAMS) });
    const a = call(s, "rigEffectRead", { layer: { name: "Holder" }, effect: { name: "Custom Rig" } });
    expect(a.effect).toMatchObject({ index: 3, name: "Custom Rig", match_name: MN });
    expect(a.params.map((p: any) => p.name)).toEqual(["Size", "Turn", "Mode", "On", "Tint"]);
    const b = call(s, "rigEffectRead", { layer: { name: "Holder" }, effect: { index: 3 } });
    expect(b.params).toHaveLength(5);
    expect(failure(s, "rigEffectRead", { layer: { name: "Holder" }, effect: { name: "Nope" } }).kind).toBe("not_found");
    expect(s.undo.begun).toBe(1);
  });

  it("marks the no-value parameters that open and close groups, as AE lists a custom effect flat", () => {
    const s = scene();
    const nv = (name: string, i: number) => ({ name, match_name: pmn(i), type: PropertyValueType.NO_VALUE, value: null });
    s.project.presets[FFX] = presetDef({
      params: [
        { name: "Size", match_name: pmn(1), type: PropertyValueType.OneD, value: 0 },
        nv("Look", 2),
        { name: "Tint", match_name: pmn(3), type: PropertyValueType.COLOR, value: [1, 1, 1, 1] },
        nv("", 4),
      ],
    });
    call(s, "rigEffectApply", { layer: { name: "Holder" }, ffx_path: FFX, effect: EFFECT, params: [{ ...PARAMS.size }, { ...PARAMS.tint, index: 3, match_name: pmn(3) }] });
    const r = call(s, "rigEffectRead", { layer: { name: "Holder" }, effect: { name: "Custom Rig" } });
    expect(r.params.map((p: any) => [p.name, p.no_value === true, "value" in p])).toEqual([
      ["Size", false, true],
      ["Look", true, false],
      ["Tint", false, true],
      ["", true, false],
    ]);
  });

  it("state reports a missing effect and a count above one, and the comp's size", () => {
    const s = scene();
    const none = call(s, "rigEffectState", { layer: { name: "Holder" }, effect: { match_name: MN } });
    expect(none.effect).toMatchObject({ found: false, count: 0 });
    expect(none.layer_effects).toHaveLength(2);
    // A point's default is a percent of the comp's size, so the read-back carries it.
    expect(none.comp).toMatchObject({ width: 640, height: 360 });
  });
});
