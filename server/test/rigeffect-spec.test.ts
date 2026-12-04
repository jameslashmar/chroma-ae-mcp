import { describe, expect, it } from "vitest";
import { zodToJsonSchema } from "../src/schema.js";
import {
  MAX_GROUP_DEPTH,
  MAX_PARAMS,
  PSEUDO_MATCH_RE,
  RigEffectSpecSchema,
  controlExpression,
  hostParams,
  newPseudoMatchName,
  normaliseRigEffect,
  paramMatchName,
  parseColor,
  planParams,
  type RigControlInput,
  type RigEffect,
} from "../src/tools/ext/rigeffect-spec.js";

const norm = (controls: RigControlInput[], name = "Rig") => normaliseRigEffect({ name, controls });
const ok = (controls: RigControlInput[], name = "Rig"): RigEffect => {
  const r = norm(controls, name);
  if (!r.ok) throw new Error(r.problems.join("\n"));
  return r.effect;
};
const problems = (controls: RigControlInput[], name = "Rig") => {
  const r = norm(controls, name);
  return r.ok ? [] : r.problems;
};

describe("rig effect spec: normalising", () => {
  it("fills every default, per type", () => {
    const fx = ok([
      { type: "slider", name: "Size" },
      { type: "angle", name: "Turn" },
      { type: "checkbox", name: "On" },
      { type: "color", name: "Tint" },
      { type: "point", name: "Centre" },
      { type: "popup", name: "Mode", items: ["(-", "A", "B"] },
      { type: "layer", name: "Target" },
      { type: "group", name: "Look", controls: [{ type: "label", name: "Notes" }] },
    ]);
    expect(fx.controls).toEqual([
      { type: "slider", name: "Size", default: 0, valid_min: -1e6, valid_max: 1e6, slider_min: 0, slider_max: 100, precision: 2, percent: false, pixel: false, invisible: false, keyframes: true, hold: false },
      { type: "angle", name: "Turn", default: 0, keyframes: true, hold: false },
      { type: "checkbox", name: "On", default: false, label: "", keyframes: true },
      { type: "color", name: "Tint", default: [1, 1, 1], keyframes: true, hold: false },
      { type: "point", name: "Centre", default: [50, 50], invisible: false, keyframes: true, hold: false },
      // The first real item is the default, not a separator.
      { type: "popup", name: "Mode", items: ["(-", "A", "B"], default: 2, keyframes: true, hold: false },
      { type: "layer", name: "Target", default_self: false },
      { type: "group", name: "Look", collapsed: false, invisible: false, controls: [{ type: "label", name: "Notes", dim: false }] },
    ]);
  });

  it("keeps what was given, and fits the slider range to a narrow valid range", () => {
    const fx = ok([
      { type: "slider", name: "A", default: 5, valid_min: 1, valid_max: 10, precision: 0, percent: true, keyframes: false },
      { type: "slider", name: "B", valid_min: -50, valid_max: -10 },
      { type: "color", name: "C", default: "#ff8000", hold: true },
      { type: "checkbox", name: "D", default: true, label: "Enabled" },
      { type: "group", name: "G", controls: [] },
      { type: "label", name: "L" },
      { type: "layer", name: "Me", default_self: true },
    ]);
    expect(fx.controls[0]).toMatchObject({ default: 5, valid_min: 1, valid_max: 10, slider_min: 1, slider_max: 10, precision: 0, percent: true, pixel: false, keyframes: false });
    // A valid range below zero: the slider spans it and the default sits at its top.
    expect(fx.controls[1]).toMatchObject({ valid_min: -50, valid_max: -10, slider_min: -50, slider_max: -10, default: -10 });
    expect(fx.controls[2]).toMatchObject({ default: [1, 128 / 255, 0], hold: true });
    expect(fx.controls[3]).toMatchObject({ default: true, label: "Enabled" });
    expect(fx.controls[4]).toMatchObject({ collapsed: false, invisible: false, controls: [] });
    expect(fx.controls[5]).toMatchObject({ dim: false });
    expect(fx.controls[6]).toMatchObject({ default_self: true });
  });

  it("refuses names used twice anywhere in the effect, and convert fields in a build", () => {
    expect(problems([{ type: "slider", name: "A" }, { type: "group", name: "G", controls: [{ type: "angle", name: "A" }] }]).join(" ")).toMatch(/used twice/);
    expect(problems([{ type: "slider", name: "A", from: "Old" }]).join(" ")).toMatch(/convert only/);
    expect(problems([{ type: "slider", name: "A", new: true }]).join(" ")).toMatch(/convert only/);
    expect(normaliseRigEffect({ name: "Rig", controls: [{ type: "slider", name: "A", from: "Old" }] }, { allowConvertFields: true }).ok).toBe(true);
    expect(problems([{ name: "A" }]).join(" ")).toMatch(/type is missing/);
  });

  it("refuses fields that do not apply to the type", () => {
    expect(problems([{ type: "angle", name: "A", items: ["x"] }]).join(" ")).toMatch(/items does not apply to a angle/);
    expect(problems([{ type: "layer", name: "L", keyframes: false }]).join(" ")).toMatch(/keyframes does not apply/);
    expect(problems([{ type: "label", name: "L", controls: [] }]).join(" ")).toMatch(/controls does not apply/);
    expect(problems([{ type: "checkbox", name: "C", hold: true }]).join(" ")).toMatch(/hold does not apply|always holds/);
    expect(problems([{ type: "angle", name: "A", keyframes: true, items: ["x"] }]).join(" ")).toMatch(/items does not apply/);
  });

  it("refuses what the encoder can't write yet: 3D points, invisible, collapsed, dim, percent with pixel", () => {
    expect(problems([{ type: "point3d", name: "P" }]).join(" ")).toMatch(/3D point controls can't go into a custom effect yet/);
    expect(problems([{ type: "slider", name: "S", invisible: true }]).join(" ")).toMatch(/invisible is not supported yet/);
    expect(problems([{ type: "group", name: "G", collapsed: true, controls: [] }]).join(" ")).toMatch(/collapsed is not supported yet/);
    expect(problems([{ type: "label", name: "L", dim: true }]).join(" ")).toMatch(/dim is not supported yet/);
    expect(problems([{ type: "slider", name: "S", percent: true, pixel: true }]).join(" ")).toMatch(/percent or pixel, not both/);
    // false is what a normalised spec carries: a saved spec read back normalises again.
    expect(problems([{ type: "group", name: "G", collapsed: false, invisible: false, controls: [] }])).toEqual([]);
    expect(problems([{ type: "angle", name: "A", default: 40000 }]).join(" ")).toMatch(/within \+-32767/);
    expect(problems([{ type: "point", name: "P", default: [40000, 0] }]).join(" ")).toMatch(/2 numbers/);
    expect(problems([{ type: "slider", name: "S", hold: true, keyframes: false }]).join(" ")).toMatch(/hold needs keyframes/);
  });

  it("checks slider ranges and defaults", () => {
    expect(problems([{ type: "slider", name: "S", valid_min: 5, valid_max: 5 }]).join(" ")).toMatch(/valid_min must be below/);
    expect(problems([{ type: "slider", name: "S", slider_min: 10, slider_max: 10 }]).join(" ")).toMatch(/slider_min must be below/);
    expect(problems([{ type: "slider", name: "S", valid_min: 0, valid_max: 10, slider_max: 20 }]).join(" ")).toMatch(/inside the valid range/);
    expect(problems([{ type: "slider", name: "S", valid_max: 10, default: 11 }]).join(" ")).toMatch(/outside the valid range/);
    expect(problems([{ type: "slider", name: "S", valid_max: 2e6 }]).join(" ")).toMatch(/within \+-1000000/);
    expect(problems([{ type: "slider", name: "S", default: true }]).join(" ")).toMatch(/default is a number/);
    expect(problems([{ type: "angle", name: "A", default: 2e9 }]).join(" ")).toMatch(/degrees/);
    expect(problems([{ type: "checkbox", name: "C", default: 1 }]).join(" ")).toMatch(/true or false/);
    expect(problems([{ type: "checkbox", name: "C", label: "x".repeat(32) }]).join(" ")).toMatch(/checkbox label/);
  });

  it("checks colours, points and popups", () => {
    expect(problems([{ type: "color", name: "C", default: [2, 0, 0] }]).join(" ")).toMatch(/colour/);
    expect(problems([{ type: "color", name: "C", default: "#12345" }]).join(" ")).toMatch(/colour/);
    expect(problems([{ type: "point", name: "P", default: [1, 2, 3] }]).join(" ")).toMatch(/2 numbers/);
    expect(problems([{ type: "point3d", name: "P", default: [1, 2] }]).join(" ")).toMatch(/3 numbers/);
    expect(problems([{ type: "popup", name: "M" }]).join(" ")).toMatch(/needs items/);
    expect(problems([{ type: "popup", name: "M", items: ["a|b"] }]).join(" ")).toMatch(/'\|'/);
    expect(problems([{ type: "popup", name: "M", items: ["a", "a"] }]).join(" ")).toMatch(/unique/);
    expect(problems([{ type: "popup", name: "M", items: ["a", "(-", "(-", "b"] }])).toEqual([]);
    expect(problems([{ type: "popup", name: "M", items: ["a", "b"], default: 3 }]).join(" ")).toMatch(/from 1 to 2/);
    expect(problems([{ type: "popup", name: "M", items: ["a", "(-"], default: 2 }]).join(" ")).toMatch(/separator/);
    const long = Array.from({ length: 30 }, (_, i) => `Item number ${i}`);
    expect(problems([{ type: "popup", name: "M", items: long }]).join(" ")).toMatch(/254 bytes/);
  });

  it("checks names, nesting depth and the parameter count", () => {
    expect(problems([{ type: "slider", name: "S" }], 'Say "hi"').join(" ")).toMatch(/effect name/);
    expect(problems([{ type: "slider", name: "S" }], " Rig").join(" ")).toMatch(/effect name/);
    expect(problems([])).toEqual(["The effect needs at least one control."]);
    let deep: RigControlInput = { type: "slider", name: "Leaf" };
    for (let i = 0; i <= MAX_GROUP_DEPTH; i++) deep = { type: "group", name: `G${i}`, controls: [deep] };
    expect(problems([deep]).join(" ")).toMatch(/nest at most/);
    const many = Array.from({ length: MAX_PARAMS + 1 }, (_, i) => ({ type: "slider" as const, name: `S${i}` }));
    expect(problems(many).join(" ")).toMatch(/301 parameters/);
    const labels = Array.from({ length: MAX_PARAMS / 2 }, (_, i) => ({ type: "label" as const, name: `L${i}` }));
    expect(problems(labels)).toEqual([]);
  });

  it("the schema takes the documented names and refuses the unsafe ones", () => {
    const parse = (v: unknown) => RigEffectSpecSchema.safeParse(v).success;
    expect(parse({ name: "Hexagon Rig — v2", controls: [{ type: "slider", name: "Size (px)" }] })).toBe(true);
    expect(parse({ name: "Rig", controls: [{ type: "slider", name: "x".repeat(32) }] })).toBe(false);
    expect(parse({ name: "Rig", controls: [{ type: "slider", name: "Größe" }] })).toBe(false);
    expect(parse({ name: "Rig", controls: [{ type: "slider", name: 'a"b' }] })).toBe(false);
    expect(parse({ name: "Rig", controls: [{ type: "slider", name: "a\\b" }] })).toBe(false);
    expect(parse({ name: "Rig", controls: [{ type: "slider", name: "S", bogus: 1 }] })).toBe(false);
    expect(parse({ name: "Rig", controls: [{ type: "group", name: "G", controls: [{ type: "slider", name: "S", bogus: 1 }] }] })).toBe(false);
    expect(parse({ name: "Rig", controls: [] })).toBe(false);
  });

  it("the JSON schema lists every control field for a client", () => {
    const js = zodToJsonSchema(RigEffectSpecSchema) as any;
    const item = js.properties.controls.items;
    expect(item.type).toBe("object");
    for (const k of ["type", "name", "default", "valid_min", "slider_max", "precision", "items", "controls"]) expect(item.properties[k], k).toBeDefined();
    // Internal convert fields and what the encoder can't write yet are not offered.
    for (const k of ["from", "new", "invisible", "collapsed", "dim"]) expect(item.properties[k], k).toBeUndefined();
    expect(item.properties.type.enum).toContain("label");
    expect(item.properties.type.enum).not.toContain("point3d");
    // One line per field: the long guidance lives in the ae-rig-effects skill.
    for (const [k, v] of Object.entries(item.properties as Record<string, { description?: string }>)) expect((v.description ?? "").length, k).toBeLessThanOrEqual(140);
    expect(item.properties.controls.description).toMatch(/same fields/);
  });

  it("parses colours", () => {
    expect(parseColor("#000000")).toEqual([0, 0, 0]);
    expect(parseColor("FFFFFF")).toEqual([1, 1, 1]);
    expect(parseColor([0.1, 0.2, 0.3])).toEqual([0.1, 0.2, 0.3]);
    expect(parseColor([0.1, 0.2])).toBeNull();
    expect(parseColor("red")).toBeNull();
    expect(parseColor(3)).toBeNull();
  });
});

describe("rig effect spec: match names and the parameter plan", () => {
  it("makes Adobe-style match names, fresh each time", () => {
    const a = newPseudoMatchName();
    const b = newPseudoMatchName();
    expect(a).toMatch(PSEUDO_MATCH_RE);
    expect(a).not.toBe(b);
    expect(a.length).toBe("Pseudo/@@".length + 22);
    expect(newPseudoMatchName(() => Buffer.alloc(16, 0xff))).toBe("Pseudo/@@/////////////////////w");
    expect(paramMatchName(a, 0)).toBe(`${a}-0000`);
    expect(paramMatchName(a, 42)).toBe(`${a}-0042`);
  });

  it("numbers parameters from 1, a group and a label taking two each", () => {
    const fx = ok([
      { type: "slider", name: "A" },
      { type: "group", name: "G", controls: [{ type: "checkbox", name: "B" }, { type: "group", name: "Inner", controls: [{ type: "angle", name: "C" }] }] },
      { type: "label", name: "Note" },
      { type: "color", name: "D" },
    ]);
    const plan = planParams(fx).map((p) => [p.index, p.role, p.control.name, p.path.join("/")]);
    expect(plan).toEqual([
      [1, "value", "A", ""],
      [2, "group_start", "G", ""],
      [3, "value", "B", "G"],
      [4, "group_start", "Inner", "G"],
      [5, "value", "C", "G/Inner"],
      [6, "group_end", "Inner", "G"],
      [7, "group_end", "G", ""],
      [8, "group_start", "Note", ""],
      [9, "group_end", "Note", ""],
      [10, "value", "D", ""],
    ]);
    const mn = "Pseudo/@@AAAAAAAAAAAAAAAAAAAAAA";
    expect(hostParams(fx, mn)).toEqual([
      { index: 1, match_name: `${mn}-0001`, name: "A", type: "slider", path: [] },
      { index: 3, match_name: `${mn}-0003`, name: "B", type: "checkbox", path: ["G"] },
      { index: 5, match_name: `${mn}-0005`, name: "C", type: "angle", path: ["G", "Inner"] },
      { index: 10, match_name: `${mn}-0010`, name: "D", type: "color", path: [] },
    ]);
    expect(controlExpression("Hex Rig", "Size (px)")).toBe('effect("Hex Rig")("Size (px)")');
  });
});
