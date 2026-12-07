import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeError } from "../src/host.js";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineBlockedError, QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { zodToJsonSchema } from "../src/schema.js";
import { familyTool } from "../src/tool-families.js";
import { CORE_TOOL_NAMES, groupOf, rankTools } from "../src/toolsets.js";
import { AGENT_SAFETY_GUIDANCE, type ToolContext } from "../src/tools/common.js";
import { encodeRigEffectFfx } from "../src/tools/ext/rigeffect-ffx.js";
import { hostParams, normaliseRigEffect, planParams, type RigEffect } from "../src/tools/ext/rigeffect-spec.js";
import {
  findSaved,
  globalSavedDir,
  legacyProjectSavedDir,
  listSaved,
  presetFileName,
  projectSavedDir,
  saveTarget,
  storedSpec,
  storeEffect,
  storeId,
  writeSaved,
  type SaveTarget,
} from "../src/tools/ext/rigeffect-store.js";
import {
  AeRigEffectBuildSchema,
  AeRigEffectConvertSchema,
  AeRigEffectReadSchema,
  convertMismatches,
  expectedParamValue,
  expressionErrors,
  frameOf,
  fillConvertSpec,
  layoutOfParams,
  LIST_CAP,
  niceCeil,
  putList,
  rigEffectTools,
  savedSources,
  sectionsOf,
  sectionsToSpec,
  valueMatches,
  type EffectState,
  type Inspect,
} from "../src/tools/ext/rigeffect.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-rigfx-"));
  tmpDirs.push(d);
  return d;
};

const tool = (name: string) => rigEffectTools.find((t) => t.name === name)!;
const expectArg = { project_path: "<unsaved>" };
const MN = "Pseudo/@@AAECAwQFBgcICQoLDA0ODw";
const MN2 = "Pseudo/@@BBECAwQFBgcICQoLDA0ODw";

function effectOf(controls: unknown[], name = "Hex Rig"): RigEffect {
  const r = normaliseRigEffect({ name, controls: controls as never });
  if (!r.ok) throw new Error(r.problems.join("\n"));
  return r.effect;
}

/** A panel host whose evalScript answers from a script per host function, recording every call. The guard passes for the expect it is given. */
function fakeAe(results: Record<string, Array<unknown | ((args: any) => unknown)>>, opts: { guardOk?: boolean; dataDir?: string } = {}) {
  const calls: Array<{ fn: string; args: any }> = [];
  const dir = opts.dataDir ?? tmp();
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(dir, "quarantine.json"));
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
      calls.push({ fn, args });
      if (fn === "checkGuard") {
        const ok = opts.guardOk !== false;
        return { ok: true, result: { ok, project_path: ok ? args.expect.project_path : "D:/other.aep", comp_id: 1, comp_is_valid: true }, durationMs: 1 };
      }
      const next = results[fn]?.shift();
      if (next === undefined) throw new Error(`Unexpected call: ${fn}`);
      return { ok: true, result: typeof next === "function" ? (next as (a: any) => unknown)(args) : next, durationMs: 1 };
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine, dataDir: dir };
  return { ctx, calls, dir };
}

const LAYER = { id: 7, index: 1, name: "Controls", locked: false, width: 200, height: 100 };
// A point's default is a percent of the comp's size, not the layer's: the two differ on purpose.
const COMP = { id: 1, name: "Main", num_layers: 3, width: 1920, height: 1080 };

/** What rigEffectState reports for a build that landed as planned. */
function landed(effect: RigEffect, mn: string, layer = LAYER, over: Record<string, unknown> = {}): EffectState {
  const params = hostParams(effect, mn);
  return {
    comp: { id: 1, num_layers: COMP.num_layers, width: COMP.width, height: COMP.height },
    layer,
    layer_count: COMP.num_layers,
    layer_effects: [{ index: 1, name: effect.name, match_name: mn }],
    effect: {
      found: true,
      count: 1,
      index: 1,
      name: effect.name,
      match_name: mn,
      params: params.map((p) => ({ index: p.index, name: p.name, match_name: p.match_name, found: true, value: over[p.name] ?? defaultValue(effect, p.name, layer), num_keys: 0, expression: "", expression_enabled: false, error: null })),
    },
    touched: [],
    stale_refs: [],
  };
}

function defaultValue(effect: RigEffect, name: string, layer: typeof LAYER): unknown {
  const flat: any[] = [];
  const walk = (l: any[]) => l.forEach((c) => (c.type === "group" ? walk(c.controls) : flat.push(c)));
  walk(effect.controls);
  const c = flat.find((x) => x.name === name);
  if (c.type === "checkbox") return c.default ? 1 : 0;
  if (c.type === "color") return [...c.default, 1];
  if (c.type === "point") return [(c.default[0] / 100) * COMP.width, (c.default[1] / 100) * COMP.height];
  if (c.type === "layer") return c.default_self ? layer.index : 0;
  return c.default;
}

const SPEC = {
  name: "Hex Rig",
  controls: [
    { type: "slider", name: "Size", default: 40, slider_max: 200 },
    { type: "group", name: "Look", controls: [{ type: "color", name: "Fill", default: "#ff0000" }, { type: "checkbox", name: "Outline", default: true }] },
    { type: "label", name: "v1" },
    { type: "point", name: "Centre" },
  ],
};

/** A build host script: inspect, apply (recording the match name), state. */
function buildHost(effectFor: (mn: string) => RigEffect, extra: Record<string, unknown> = {}) {
  const box = { mn: "" };
  const results = {
    rigEffectInspect: [{ comp: COMP, layer: LAYER, effects: [] }],
    rigEffectApply: [
      (a: any) => {
        box.mn = a.effect.match_name;
        return { layer: { id: 7, index: 1, name: "Controls" }, effect: { index: 1, name: a.effect.name, match_name: box.mn }, params_found: a.params.length, layers_added: 0, selection_restored: true, stray_layers_removed: [], ...extra };
      },
    ],
    rigEffectState: [() => landed(effectFor(box.mn), box.mn)],
  };
  return { results, box };
}

// ---------- tools ----------

describe("rig effect tools", () => {
  it("exports build, convert and read; the writers take expect, point at the skill and end with the safety text", () => {
    expect(rigEffectTools.map((t) => t.name)).toEqual(["ae_rig_effect_build", "ae_rig_effect_convert", "ae_rig_effect_read"]);
    for (const n of ["ae_rig_effect_build", "ae_rig_effect_convert"]) {
      const d = tool(n).description;
      expect(d.endsWith(AGENT_SAFETY_GUIDANCE)).toBe(true);
      expect(d).toContain("ae-rig-effects skill");
      // Short: a few sentences plus the safety text; the guidance lives in the skill.
      expect(d.length - AGENT_SAFETY_GUIDANCE.length).toBeLessThan(520);
      expect(tool(n).schema.safeParse({}).success).toBe(false);
    }
    expect(tool("ae_rig_effect_read").description).not.toContain(AGENT_SAFETY_GUIDANCE);
  });

  it("keeps every field's description to one short line", () => {
    for (const t of rigEffectTools) {
      const props = (zodToJsonSchema(t.schema) as { properties: Record<string, { description?: string; items?: { properties?: Record<string, { description?: string }> } }> }).properties;
      for (const [k, v] of Object.entries(props)) {
        expect((v.description ?? "").length, `${t.name}.${k}`).toBeLessThanOrEqual(140);
        for (const [k2, v2] of Object.entries(v.items?.properties ?? {})) expect((v2.description ?? "").length, `${t.name}.${k}.${k2}`).toBeLessThanOrEqual(140);
      }
    }
  });

  it("build takes a spec or a saved name; convert takes name and sections or a saved name", () => {
    const b = (v: Record<string, unknown>) => AeRigEffectBuildSchema.safeParse({ comp_id: 1, layer: { index: 1 }, expect: expectArg, ...v }).success;
    expect(b({ effect: SPEC })).toBe(true);
    expect(b({ saved: "Hex Rig" })).toBe(true);
    expect(b({})).toBe(false);
    expect(b({ effect: SPEC, saved: "Hex Rig" })).toBe(false);
    expect(b({ saved: "../up" })).toBe(false);
    expect(b({ effect: SPEC, save_as: "nul", save_scope: "global" })).toBe(false);
    expect(b({ effect: SPEC, save_as: "COM1.rig", save_scope: "global" })).toBe(false);
    expect(b({ effect: SPEC, save_as: "Console", save_scope: "global" })).toBe(true);
    expect(b({ effect: SPEC, save_as: "Hex Rig v2", save_scope: "global" })).toBe(true);
    expect(b({ effect: { name: "R", controls: [{ type: "point3d", name: "P" }] } })).toBe(false);
    const c = (v: Record<string, unknown>) => AeRigEffectConvertSchema.safeParse({ comp_id: 1, layer: { index: 1 }, expect: expectArg, ...v }).success;
    expect(c({ name: "Hex Rig", sections: [{ name: "Shape", controls: ["Radius"] }] })).toBe(true);
    expect(c({ name: "Hex Rig", sections: [{ controls: ["Radius"] }], overrides: [{ control: "Radius", slider_max: 500 }] })).toBe(true);
    expect(c({ saved: "Hex Rig" })).toBe(true);
    expect(c({ saved: "Hex Rig", name: "X" })).toBe(false);
    expect(c({ name: "Hex Rig" })).toBe(false);
    expect(c({ name: "Hex Rig", sections: [{ name: "Shape", controls: [] }] })).toBe(false);
    expect(c({ name: "Hex Rig", sections: [{ controls: ["A"] }], overrides: [{ control: "A", type: "angle" }] })).toBe(false);
  });

  it("read takes exactly one source", () => {
    const p = (v: unknown) => AeRigEffectReadSchema.safeParse(v).success;
    expect(p({ ffx_path: "C:/x.ffx" })).toBe(true);
    expect(p({ comp_id: 1, layer: { index: 1 }, effect_name: "Rig" })).toBe(true);
    expect(p({ comp_id: 1, layer: { index: 1 }, effect_index: 2 })).toBe(true);
    expect(p({ saved: "Hex Rig" })).toBe(true);
    expect(p({ list_saved: true })).toBe(true);
    expect(p({})).toBe(false);
    expect(p({ list_saved: false })).toBe(false);
    expect(p({ ffx_path: "C:/x.ffx", comp_id: 1 })).toBe(false);
    expect(p({ saved: "A", list_saved: true })).toBe(false);
    expect(p({ comp_id: 1, layer: { index: 1 } })).toBe(false);
    expect(p({ comp_id: 1, layer: { index: 1 }, effect_name: "A", effect_index: 1 })).toBe(false);
  });
});

describe("rig effect tools: reach and cost", () => {
  it("are not core: rig_paths only, found by search as the ae_rig_effect family", () => {
    for (const t of rigEffectTools) {
      expect(CORE_TOOL_NAMES).not.toContain(t.name);
      expect(groupOf(t.name)).toBe("rig_paths");
    }
    for (const q of ["custom effect", "pseudo effect", "organise controls", "effect controls groups", "organize controls"]) {
      expect(rankTools(q)[0]?.tool.name, q).toBe("ae_rig_effect");
    }
  });

  it("the family stays small: its description and its schema", () => {
    const fam = familyTool("ae_rig_effect")!;
    expect(fam.members.map((m) => m.action)).toEqual(["build", "convert", "read"]);
    expect(fam.description.length).toBeLessThan(1800);
    expect(JSON.stringify(fam.inputJsonSchema).length).toBeLessThan(9000);
  });
});

// ---------- short results ----------

describe("rig effect results", () => {
  it("caps a list at LIST_CAP with its total, and gives it whole with detail", () => {
    const many = Array.from({ length: 12 }, (_, i) => i);
    const out: Record<string, unknown> = {};
    putList(out, "a", many, false);
    putList(out, "b", [], false);
    putList(out, "c", [1, 2], false);
    putList(out, "d", many, true);
    expect(out).toEqual({ a: many.slice(0, LIST_CAP), a_total: 12, c: [1, 2], d: many });
  });

  it("summarises sections from a spec and from a parameter list", () => {
    const fx = effectOf([...SPEC.controls, { type: "slider", name: "Tail" }]);
    expect(sectionsOf(fx)).toEqual([{ name: null, controls: 1 }, { name: "Look", controls: 2 }, { name: null, controls: 2 }]);
    expect(sectionsOf(fx, true)[1]).toEqual({ name: "Look", controls: ["Fill", "Outline"] });
  });

  it("reads the layout of an applied effect from AE's flat parameter list, as build reports it", () => {
    // The live test's effect: 12 controls, a nested group and a label, 20 parameters in AE 26.3.
    const live = effectOf(
      [
        { type: "slider", name: "Size" },
        { type: "slider", name: "Mix" },
        {
          type: "group",
          name: "Shape",
          controls: [
            { type: "slider", name: "Width px" },
            { type: "angle", name: "Spin" },
            { type: "label", name: "Corners" },
            { type: "group", name: "Corner Detail", controls: [{ type: "slider", name: "Corner Count" }, { type: "checkbox", name: "Rounded" }] },
          ],
        },
        {
          type: "group",
          name: "Look",
          controls: [
            { type: "color", name: "Tint" },
            { type: "point", name: "Centre" },
            { type: "popup", name: "Mode", items: ["Soft", "Hard"] },
            { type: "layer", name: "Target" },
            { type: "layer", name: "Other" },
            { type: "slider", name: "Seed" },
          ],
        },
      ],
      "LiveTest Rig"
    );
    // As AE lists it: a group's start carries its name, its end has none, all flat.
    const flat = planParams(live).map((p) => (p.role === "value" ? { index: p.index, name: p.control.name } : { index: p.index, name: p.role === "group_start" ? p.control.name : "", no_value: true }));
    expect(flat).toHaveLength(20);
    const layout = layoutOfParams(flat);
    expect(layout.count).toBe(12);
    expect(layout.unbalanced).toBe(false);
    expect(sectionsOf(layout)).toEqual([{ name: null, controls: 2 }, { name: "Shape", controls: 4 }, { name: "Look", controls: 6 }]);
    expect(sectionsOf(layout)).toEqual(sectionsOf(live));
    expect(sectionsOf(layout, true)).toEqual(sectionsOf(live, true));
    expect(layout.controls[2]).toMatchObject({ type: "group", name: "Shape", controls: [{ name: "Width px" }, { name: "Spin" }, { type: "label", name: "Corners" }, { type: "group", name: "Corner Detail" }] });
    // An end with no start, or a start with no end, is reported.
    expect(layoutOfParams([{ name: "A" }, { name: "", no_value: true }]).unbalanced).toBe(true);
    expect(layoutOfParams([{ name: "G", no_value: true }, { name: "A" }]).unbalanced).toBe(true);
    // An effect with real property groups (not a custom effect): sections by the host's group paths.
    const byPath = layoutOfParams([
      { name: "Size", path: [] },
      { name: "Look", group: true, path: [] },
      { name: "Fill", path: ["Look"] },
      { name: "Deep", group: true, path: ["Look"] },
      { name: "Inner", path: ["Look", "Deep"] },
      { name: "Centre", path: [] },
      { name: "" },
    ]);
    expect(byPath.count).toBe(4);
    expect(sectionsOf(byPath, true)).toEqual([
      { name: null, controls: ["Size"] },
      { name: "Look", controls: ["Fill", "Inner"] },
      { name: null, controls: ["Centre"] },
    ]);
  });
});

// ---------- the stores ----------

describe("rig effect store", () => {
  it("names folders by the match name's bytes and files by the effect name", () => {
    expect(storeId(MN)).toBe("000102030405060708090a0b0c0d0e0f");
    expect(storeId("ADBE Slider Control")).toBeNull();
    expect(presetFileName("Hex Rig \u2014 v2")).toBe("Hex Rig _ v2.ffx");
    expect(presetFileName("../..")).toBe("_.ffx");
    expect(presetFileName(". ")).toBe("effect.ffx");
    expect(presetFileName("a/b:c")).toBe("a_b_c.ffx");
    expect(presetFileName("CON")).toBe("_CON.ffx");
    expect(presetFileName("Lpt1.v2")).toBe("_Lpt1.v2.ffx");
    expect(presetFileName("Console")).toBe("Console.ffx");
  });

  it("stores the preset and its spec, never overwrites, and finds the spec again", () => {
    const dataDir = tmp();
    const ctx = { dataDir } as ToolContext;
    const fx = effectOf(SPEC.controls);
    const s = storeEffect(ctx, fx, MN, Buffer.from("RIFX"), "test");
    expect(fs.readFileSync(s.ffx, "latin1")).toBe("RIFX");
    expect(path.basename(s.ffx)).toBe("Hex Rig.ffx");
    expect(() => storeEffect(ctx, fx, MN, Buffer.from("RIFX"), "test")).toThrow();
    const back = storedSpec(ctx, MN)!;
    expect(back.effect).toEqual(fx);
    expect(back.ffx_path).toBe(s.ffx);
    expect(storedSpec(ctx, MN2)).toBeNull();
    expect(storedSpec(ctx, "ADBE Slider Control")).toBeNull();
    expect(() => storeEffect(ctx, fx, "Pseudo/nope", Buffer.alloc(1), "test")).toThrow(/match name/);
  });

  it("saves in the project's Chroma/MCP folder or globally, never over a taken name, and finds the project's first", () => {
    const root = tmp();
    const dataDir = tmp();
    const proj = path.join(root, "Show_v003.aep");
    expect(projectSavedDir(proj)).toBe(path.join(root, "Chroma", "MCP", "Show_v003 effects"));
    expect(legacyProjectSavedDir(proj)).toBe(path.join(root, "Show_v003 chroma effects"));
    expect(projectSavedDir("<unsaved>")).toBeNull();
    expect(legacyProjectSavedDir("<unsaved>")).toBeNull();
    // A copy opened from the MCP's own backups saves in the project's own Chroma/MCP folder (projectHome).
    expect(projectSavedDir(path.join(root, "Chroma", "MCP", "backups", "Show_v003.aep"))).toBe(projectSavedDir(proj));
    expect(saveTarget("<unsaved>", dataDir, "Rig", "project")).toMatchObject({ problem: expect.stringMatching(/not been saved/) });
    const fx = effectOf(SPEC.controls);
    const ffx = encodeRigEffectFfx(fx, MN);
    const t = saveTarget(proj, dataDir, "Hex Rig", "project") as SaveTarget;
    expect(fs.existsSync(t.dir)).toBe(false);
    writeSaved(t, ffx, { version: 1, name: "Hex Rig", match_name: MN, created: "now", tool: "test", effect: fx });
    expect(fs.readdirSync(t.dir).sort()).toEqual(["Hex Rig.ffx", "Hex Rig.json"]);
    expect(saveTarget(proj, dataDir, "hex rig", "project")).toMatchObject({ problem: expect.stringMatching(/already exists/) });
    expect(() => writeSaved(t, ffx, { version: 1, name: "Hex Rig", match_name: MN, created: "now", tool: "test", effect: fx })).toThrow();
    // A global one of the same name: the project's wins.
    const g = saveTarget(proj, dataDir, "Hex Rig", "global") as SaveTarget;
    expect(g.dir).toBe(globalSavedDir(dataDir));
    writeSaved(g, encodeRigEffectFfx(fx, MN2), { version: 1, name: "Hex Rig", match_name: MN2, created: "now", tool: "test", effect: fx, sources: [{ from: "Old Size", name: "Size" }] });
    const hit = findSaved(proj, dataDir, "HEX RIG");
    expect(hit).toMatchObject({ scope: "project", file: { match_name: MN } });
    expect(findSaved("<unsaved>", dataDir, "Hex Rig")).toMatchObject({ scope: "global", file: { match_name: MN2, sources: [{ from: "Old Size", name: "Size" }] } });
    expect(findSaved(proj, dataDir, "Nope")).toMatchObject({ error: expect.stringMatching(/list_saved/) });
    expect(listSaved(proj, dataDir)).toEqual({
      saved: [
        { name: "Hex Rig", scope: "project", controls: 4, converted: false, created: "now" },
        { name: "Hex Rig", scope: "global", controls: 4, converted: true, created: "now" },
      ],
      total: 2,
    });
  });

  it("still finds effects saved beside the .aep by earlier versions, and never writes there", async () => {
    const root = tmp();
    const dataDir = tmp();
    const proj = path.join(root, "SH140-002.aep");
    const old = legacyProjectSavedDir(proj)!;
    expect(old).toBe(path.join(root, "SH140-002 chroma effects"));
    const fx = effectOf(SPEC.controls, "HEX Rig");
    const oldTarget: SaveTarget = { name: "HEX Rig", scope: "project", dir: old, ffx: path.join(old, "HEX Rig.ffx"), json: path.join(old, "HEX Rig.json") };
    writeSaved(oldTarget, encodeRigEffectFfx(fx, MN), { version: 1, name: "HEX Rig", match_name: MN, created: "then", tool: "test", effect: fx });
    const before = fs.readdirSync(old).sort();
    // Listed, found and read from the old folder, which says so.
    expect(listSaved(proj, dataDir)).toEqual({ saved: [{ name: "HEX Rig", scope: "project", controls: 4, converted: false, created: "then", old_folder: true }], total: 1 });
    expect(findSaved(proj, dataDir, "hex rig")).toMatchObject({ scope: "project", old_folder: true, ffx_path: oldTarget.ffx, file: { match_name: MN } });
    // Its name is taken for the project: a new save of that name is refused, another name goes to Chroma/MCP.
    expect(saveTarget(proj, dataDir, "HEX Rig", "project")).toMatchObject({ problem: expect.stringContaining(old) });
    expect(saveTarget(proj, dataDir, "Other Rig", "project")).toMatchObject({ dir: projectSavedDir(proj) });
    expect(saveTarget(proj, dataDir, "HEX Rig", "global")).toMatchObject({ dir: globalSavedDir(dataDir) });
    // Through the tool: refused before anything is sent to After Effects.
    const taken = fakeAe({}, { dataDir });
    const refused: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: SPEC, save_as: "HEX Rig", expect: { project_path: proj } }, taken.ctx);
    expect(refused).toMatchObject({ ok: false, error: "bad_args", message: expect.stringContaining("SH140-002 chroma effects") });
    expect(taken.calls).toEqual([]);
    // Build and read by name apply the old preset as it is.
    const host = buildHost(() => fx);
    const b = fakeAe({ ...host.results, status: [{ project_path: proj }] }, { dataDir });
    const re: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 2 }, saved: "HEX Rig", expect: { project_path: proj } }, b.ctx);
    expect(re.receipt.mismatches).toEqual([]);
    expect(re.from_saved).toEqual({ name: "HEX Rig", scope: "project", old_folder: true });
    expect(host.box.mn).toBe(MN);
    expect(b.calls.find((c) => c.fn === "rigEffectApply")!.args.ffx_path).toBe(oldTarget.ffx.replace(/\\/g, "/"));
    const one: any = await tool("ae_rig_effect_read").handler({ saved: "HEX Rig" }, b.ctx);
    expect(one.saved).toMatchObject({ name: "HEX Rig", scope: "project", ffx_path: oldTarget.ffx, old_folder: true });
    // Nothing was written beside the .aep, and no Chroma/MCP folder was made.
    expect(fs.readdirSync(old).sort()).toEqual(before);
    expect(fs.readdirSync(root).sort()).toEqual(["SH140-002 chroma effects"]);
    // One of the same name in Chroma/MCP (copied there by hand) wins; both are listed.
    const now = projectSavedDir(proj)!;
    writeSaved({ name: "HEX Rig", scope: "project", dir: now, ffx: path.join(now, "HEX Rig.ffx"), json: path.join(now, "HEX Rig.json") }, encodeRigEffectFfx(fx, MN2), { version: 1, name: "HEX Rig", match_name: MN2, created: "now", tool: "test", effect: fx });
    expect(findSaved(proj, dataDir, "HEX Rig")).toMatchObject({ file: { match_name: MN2 } });
    expect((findSaved(proj, dataDir, "HEX Rig") as any).old_folder).toBeUndefined();
    expect(listSaved(proj, dataDir).saved.map((e) => [e.name, e.old_folder ?? false])).toEqual([["HEX Rig", false], ["HEX Rig", true]]);
  });

  it("reports a broken saved effect instead of using it", () => {
    const dataDir = tmp();
    const dir = globalSavedDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "Half.json"), "{}");
    expect(findSaved(undefined, dataDir, "Half")).toMatchObject({ error: expect.stringMatching(/Only the \.json/) });
    fs.writeFileSync(path.join(dir, "Bad.json"), "{ nope");
    fs.writeFileSync(path.join(dir, "Bad.ffx"), "x");
    expect(findSaved(undefined, dataDir, "Bad")).toMatchObject({ error: expect.stringMatching(/can't be read/) });
    fs.writeFileSync(path.join(dir, "Odd.json"), JSON.stringify({ match_name: MN, effect: { name: "Odd", controls: [{ type: "slider", name: "A", invisible: true }] } }));
    fs.writeFileSync(path.join(dir, "Odd.ffx"), "x");
    expect(findSaved(undefined, dataDir, "Odd")).toMatchObject({ error: expect.stringMatching(/problems/) });
    expect(listSaved(undefined, dataDir).saved.map((s) => [s.name, !!s.error])).toEqual([
      ["Bad", true],
      ["Half", true],
      ["Odd", true],
    ]);
  });
});

// ---------- values ----------

describe("rig effect values", () => {
  it("expects each type's starting value: points in percent of the comp, a this-layer control at the layer", () => {
    const fx = effectOf([
      { type: "slider", name: "S", default: 3 },
      { type: "checkbox", name: "C", default: true },
      { type: "color", name: "K", default: [0.5, 0.25, 0] },
      { type: "point", name: "P", default: [25, 50] },
      { type: "layer", name: "L", default_self: true },
      { type: "layer", name: "N" },
      { type: "popup", name: "M", items: ["a", "b"], default: 2 },
    ]);
    const byName = Object.fromEntries((fx.controls as any[]).map((c) => [c.name, c]));
    // What AE 26.3 read back: [25, 75] on a 100x100 null in a 1920x1080 comp is [480, 810].
    const at = frameOf({ layer: { index: 4 }, comp: { width: 1920, height: 1080 } });
    expect(at).toEqual({ layer_index: 4, comp_width: 1920, comp_height: 1080 });
    expect(expectedParamValue(byName.S, at)).toEqual([3]);
    expect(expectedParamValue(byName.C, at)).toEqual([1]);
    expect(expectedParamValue(byName.K, at)).toEqual([0.5, 0.25, 0]);
    expect(expectedParamValue(byName.P, at)).toEqual([480, 540]);
    expect(expectedParamValue({ ...byName.P, default: [25, 75] }, at)).toEqual([480, 810]);
    expect(expectedParamValue(byName.P, { layer_index: 1 })).toBeNull();
    expect(expectedParamValue(byName.L, at)).toEqual([4]);
    expect(expectedParamValue(byName.L, {})).toBeNull();
    expect(expectedParamValue(byName.N, at)).toEqual([0]);
    expect(expectedParamValue(byName.M, at)).toEqual([2]);
    expect(valueMatches([1], true)).toBe(true);
    expect(valueMatches([1, 2], [1, 2, 0])).toBe(true);
    expect(valueMatches([1, 2], [1])).toBe(false);
    expect(valueMatches([1], "x")).toBe(false);
    expect(valueMatches([1000], 1000.5)).toBe(true);
    expect(valueMatches([1000], 1002)).toBe(false);
  });

  it("tells the host which layer controls to point at their own layer (AE ignores that default in a preset)", () => {
    const fx = effectOf([{ type: "layer", name: "Self", default_self: true }, { type: "layer", name: "None" }, { type: "slider", name: "S" }]);
    expect(hostParams(fx, MN).map((p) => [p.name, p.self ?? false])).toEqual([["Self", true], ["None", false], ["S", false]]);
  });

  it("rounds ranges up to 1, 2 or 5 times a power of ten", () => {
    expect(niceCeil(0)).toBe(0);
    expect(niceCeil(101)).toBe(200);
    expect(niceCeil(250)).toBe(500);
    expect(niceCeil(600)).toBe(1000);
    expect(niceCeil(0.3)).toBeCloseTo(0.5);
    expect(niceCeil(100)).toBe(100);
  });
});

// ---------- build ----------

describe("ae_rig_effect_build", () => {
  it("refuses a bad spec before anything is written or sent", async () => {
    const { ctx, calls, dir } = fakeAe({});
    const out: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: { name: "Rig", controls: [{ type: "slider", name: "A" }, { type: "angle", name: "A" }] }, expect: expectArg }, ctx);
    expect(out).toMatchObject({ ok: false, error: "bad_args" });
    expect(out.problems.join(" ")).toMatch(/used twice/);
    expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(dir, "rig-effects"))).toBe(false);
  });

  it("writes the preset, applies it, checks every control, and answers in a few lines", async () => {
    const effect = effectOf(SPEC.controls);
    const { results, box } = buildHost(() => effect);
    const { ctx, calls, dir } = fakeAe(results);
    const out: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { name: "Controls" }, effect: SPEC, expect: expectArg }, ctx);
    const mn = box.mn;
    expect(out.receipt.mismatches).toEqual([]);
    expect(out.applied).toBe(true);
    expect(mn).toMatch(/^Pseudo\/@@[A-Za-z0-9+/]{22}$/);
    expect(out).toMatchObject({
      effect: { index: 1, name: "Hex Rig", match_name: mn },
      controls: 4,
      sections: [{ name: null, controls: 1 }, { name: "Look", controls: 2 }, { name: null, controls: 1 }],
      read_with: 'effect("Hex Rig")("Size")',
      selection_restored: true,
    });
    expect(out.controls_list).toBeUndefined();
    // The receipt keeps counts, not the reads.
    expect(out.receipt.before).toEqual({ layer: "Controls", effects: 0, expression_controls: 0 });
    expect(out.receipt.after).toMatchObject({ effect: { found: true, count: 1, index: 1, name: "Hex Rig" }, params: 4, params_found: 4 });
    expect(JSON.stringify(out).length).toBeLessThan(1500);
    // The file is where the result says, under the data folder, with its spec.
    expect(out.ffx_path.startsWith(path.join(dir, "rig-effects"))).toBe(true);
    expect(fs.readFileSync(out.ffx_path).subarray(0, 4).toString("latin1")).toBe("RIFX");
    expect(storedSpec(ctx, mn)?.effect.name).toBe("Hex Rig");
    const apply = calls.find((c) => c.fn === "rigEffectApply")!.args;
    expect(apply.ffx_path).not.toContain("\\");
    expect(apply.effect).toEqual({ name: "Hex Rig", match_name: mn });
    expect(apply.params.map((p: any) => p.match_name)).toEqual([`${mn}-0001`, `${mn}-0003`, `${mn}-0004`, `${mn}-0008`]);
    expect(apply.expect).toEqual({ ...expectArg, comp_id: 1 });
    const state = calls.find((c) => c.fn === "rigEffectState")!.args;
    expect(state.layer).toEqual({ id: 7 });
    expect(state.effect).toEqual({ match_name: mn });
    expect(calls.map((c) => c.fn)).toEqual(["checkGuard", "rigEffectInspect", "rigEffectApply", "rigEffectState"]);
  });

  it("gives every control and the whole read-back with detail", async () => {
    const effect = effectOf(SPEC.controls);
    const { results } = buildHost(() => effect);
    const { ctx } = fakeAe(results);
    const out: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: SPEC, detail: true, expect: expectArg }, ctx);
    expect(out.controls_list.map((c: any) => [c.name, c.index, c.group ?? null, c.expression])).toEqual([
      ["Size", 1, null, 'effect("Hex Rig")("Size")'],
      ["Fill", 3, "Look", 'effect("Hex Rig")("Fill")'],
      ["Outline", 4, "Look", 'effect("Hex Rig")("Outline")'],
      ["Centre", 8, null, 'effect("Hex Rig")("Centre")'],
    ]);
    expect(out.receipt.after.effect.params).toHaveLength(4);
    expect(out.moved_last).toBeUndefined();
    // When AE put the effect elsewhere and the host moved it last, the result says so.
    const moved = buildHost(() => effect, { moved_last: true });
    const out2: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: SPEC, expect: expectArg }, fakeAe(moved.results).ctx);
    expect(out2.moved_last).toBe(true);
  });

  it("reports what the read-back does not show: a missing control, a wrong value, a new layer, a second copy", async () => {
    const effect = effectOf(SPEC.controls);
    let mn = "";
    const { ctx } = fakeAe({
      rigEffectInspect: [{ comp: COMP, layer: LAYER, effects: [] }],
      rigEffectApply: [(a: any) => ((mn = a.effect.match_name), { layer: { id: 7, index: 1, name: "Controls" }, effect: { index: 1, name: "Hex Rig", match_name: mn } })],
      rigEffectState: [
        () => {
          // Centre at 50% of the 200x100 layer: AE puts it at 50% of the comp, so this is wrong.
          const s = landed(effect, mn, LAYER, { Size: 39, Centre: [100, 50] });
          s.effect!.params = s.effect!.params!.filter((p) => p.name !== "Outline");
          s.effect!.params!.find((p) => p.name === "Centre")!.index = 9;
          s.effect!.count = 2;
          s.comp!.num_layers = 4;
          return s;
        },
      ],
    });
    const out: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: SPEC, expect: expectArg }, ctx);
    expect(out.receipt.matches).toBe(false);
    expect(out.receipt.mismatches.map((m: any) => m.path).sort()).toEqual(["comp.num_layers", "effect.count", "params.Centre.index", "params.Centre.value", "params.Outline", "params.Size.value"]);
  });

  it("says so when the effect is not there at all", async () => {
    let mn = "";
    const { ctx } = fakeAe({
      rigEffectInspect: [{ comp: COMP, layer: LAYER, effects: [] }],
      rigEffectApply: [(a: any) => ((mn = a.effect.match_name), { layer: { id: 7, index: 1, name: "Controls" } })],
      rigEffectState: [() => ({ comp: { id: 1, num_layers: 3 }, layer: LAYER, effect: { found: false } })],
    });
    const out: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: SPEC, expect: expectArg }, ctx);
    expect(out.receipt.mismatches.map((m: any) => m.path)).toEqual(["effect"]);
    expect(mn).not.toBe("");
  });

  it("takes the stored preset back when the guard refuses", async () => {
    const { ctx, calls, dir } = fakeAe({}, { guardOk: false });
    await expect(tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: SPEC, expect: expectArg }, ctx)).rejects.toBeInstanceOf(BridgeError);
    expect(calls.map((c) => c.fn)).toEqual(["checkGuard"]);
    expect(fs.readdirSync(path.join(dir, "rig-effects"))).toEqual([]);
  });

  it("saves with save_as after the write, and re-applies the saved effect by name with its own match name", async () => {
    const root = tmp();
    const proj = { project_path: path.join(root, "Show.aep") };
    const effect = effectOf(SPEC.controls);
    const first = buildHost(() => effect);
    const a = fakeAe(first.results);
    const out: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: SPEC, save_as: "Hex Rig", expect: proj }, a.ctx);
    expect(out.saved).toEqual({ name: "Hex Rig", scope: "project", ffx_path: path.join(root, "Chroma", "MCP", "Show effects", "Hex Rig.ffx") });
    expect(fs.existsSync(path.join(root, "Show chroma effects"))).toBe(false);
    // A taken name is refused before anything is sent.
    const again = fakeAe({}, { dataDir: a.dir });
    const refused: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: SPEC, save_as: "Hex Rig", expect: proj }, again.ctx);
    expect(refused).toMatchObject({ ok: false, error: "bad_args", message: expect.stringMatching(/already exists/) });
    expect(again.calls).toEqual([]);
    // Re-apply on another layer: no spec, no new preset, the same match name.
    const second = buildHost(() => effect);
    const b = fakeAe(second.results, { dataDir: a.dir });
    const storeBefore = fs.readdirSync(path.join(a.dir, "rig-effects")).length;
    const re: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 2 }, saved: "Hex Rig", expect: proj }, b.ctx);
    expect(re.receipt.mismatches).toEqual([]);
    expect(second.box.mn).toBe(first.box.mn);
    expect(re.from_saved).toEqual({ name: "Hex Rig", scope: "project" });
    expect(b.calls.find((c) => c.fn === "rigEffectApply")!.args.ffx_path).toBe(out.saved.ffx_path.replace(/\\/g, "/"));
    expect(fs.readdirSync(path.join(a.dir, "rig-effects")).length).toBe(storeBefore);
    // An unknown name: nothing sent.
    const c = fakeAe({}, { dataDir: a.dir });
    const missing: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, saved: "Nope", expect: proj }, c.ctx);
    expect(missing).toMatchObject({ ok: false, error: "not_found" });
    expect(c.calls).toEqual([]);
  });

  it("refuses save_as for an unsaved project unless the scope is global", async () => {
    const { ctx, calls } = fakeAe({});
    const out: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: SPEC, save_as: "Rig", expect: expectArg }, ctx);
    expect(out).toMatchObject({ ok: false, error: "bad_args", message: expect.stringMatching(/save_scope: 'global'/) });
    expect(calls).toEqual([]);
  });

  it("refuses a saved effect whose preset does not carry just its match name", async () => {
    const dataDir = tmp();
    const fx = effectOf(SPEC.controls);
    writeSaved(saveTarget(undefined, dataDir, "Swapped", "global") as SaveTarget, encodeRigEffectFfx(fx, MN2), { version: 1, name: "Swapped", match_name: MN, created: "", tool: "", effect: fx });
    // A preset past the size limit is refused before it is read.
    const big = saveTarget(undefined, dataDir, "Huge", "global") as SaveTarget;
    writeSaved(big, Buffer.alloc(1), { version: 1, name: "Huge", match_name: MN, created: "", tool: "", effect: fx });
    fs.truncateSync(big.ffx, 33 * 1024 * 1024);
    const { ctx, calls } = fakeAe({}, { dataDir });
    const out: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, saved: "Swapped", expect: expectArg }, ctx);
    expect(out).toMatchObject({ ok: false, error: "not_found", message: expect.stringMatching(/does not carry just/) });
    const huge: any = await tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, saved: "Huge", expect: expectArg }, ctx);
    expect(huge).toMatchObject({ ok: false, error: "not_found", message: expect.stringMatching(/more than a preset/) });
    expect(calls).toEqual([]);
  });

  it("takes the stored preset back when the quarantine blocks the write", async () => {
    const { ctx, calls, dir } = fakeAe({});
    ctx.quarantine.assertClear = () => {
      throw new QuarantineBlockedError([]);
    };
    await expect(tool("ae_rig_effect_build").handler({ comp_id: 1, layer: { index: 1 }, effect: SPEC, expect: expectArg }, ctx)).rejects.toBeInstanceOf(QuarantineBlockedError);
    expect(calls).toEqual([]);
    expect(fs.readdirSync(path.join(dir, "rig-effects"))).toEqual([]);
  });
});

// ---------- convert ----------

const OLD: Inspect = {
  comp: COMP,
  layer: LAYER,
  effects: [
    { index: 1, name: "Size", match_name: "ADBE Slider Control", kind: "slider", value: 250, num_keys: 0, expression: "", expression_enabled: false },
    { index: 2, name: "Fill", match_name: "ADBE Color Control", kind: "color", value: [1, 0.5, 0, 1], num_keys: 0, expression: "", expression_enabled: false },
    { index: 3, name: "Wobble", match_name: "ADBE Slider Control", kind: "slider", value: 5, num_keys: 3, key_min: -20, key_max: 150, expression: "wiggle(2, 1)", expression_enabled: true },
    { index: 4, name: "Mode", match_name: "Pseudo/@@x", kind: "dropdown", value: 2, items: ["Soft", "Hard"], num_keys: 0 },
    { index: 5, name: "Centre", match_name: "ADBE Point Control", kind: "point", value: [100, 25], num_keys: 0 },
    { index: 6, name: "Target", match_name: "ADBE Layer Control", kind: "layer", value: 1, num_keys: 0 },
    { index: 7, name: "On", match_name: "ADBE Checkbox Control", kind: "checkbox", value: 1, num_keys: 0 },
    { index: 8, name: "Turn", match_name: "ADBE Angle Control", kind: "angle", value: 90, num_keys: 0 },
    { index: 9, name: "Glow", match_name: "ADBE Glo2", kind: null },
    { index: 10, name: "Where \"3D\"", match_name: "ADBE Point3D Control", kind: "point3d", value: [1, 2, 3], num_keys: 0 },
  ],
};

describe("ae_rig_effect_convert: the grouping", () => {
  it("turns sections and overrides into a spec whose controls name their old control", () => {
    const r = sectionsToSpec(
      "Hex Rig",
      [{ controls: ["Size"] }, { name: "Look", controls: ["Fill", "Wobble"] }],
      [{ control: "Wobble", name: "Wiggle", precision: 0 }]
    );
    if (!r.ok) throw new Error(r.problems.join(" "));
    expect(r.spec).toEqual({
      name: "Hex Rig",
      controls: [
        { name: "Size", from: "Size" },
        { type: "group", name: "Look", controls: [{ name: "Fill", from: "Fill" }, { name: "Wiggle", from: "Wobble", precision: 0 }] },
      ],
    });
  });

  it("refuses repeats, stray overrides and old names a custom effect can't take", () => {
    const fails = (sections: any[], overrides: any[] = []) => {
      const r = sectionsToSpec("R", sections, overrides);
      return r.ok ? "" : r.problems.join(" ");
    };
    expect(fails([{ controls: ["A"] }, { name: "G", controls: ["A"] }])).toMatch(/"A" is listed twice/);
    expect(fails([{ controls: ["A"] }], [{ control: "B", slider_max: 5 }])).toMatch(/"B" is not in any section/);
    expect(fails([{ controls: ["A"] }], [{ control: "A" }, { control: "A" }])).toMatch(/given twice/);
    expect(fails([{ controls: ['Where "3D"'] }])).toMatch(/give it a new name in overrides/);
    expect(fails([{ controls: ['Where "3D"'] }], [{ control: 'Where "3D"', name: "Where" }])).toBe("");
  });
});

describe("ae_rig_effect_convert: filling the spec from the layer", () => {
  it("reads each control's type and value, widens a slider to its value and keys, and keeps what was given", () => {
    const r = fillConvertSpec(
      {
        name: "Hex Rig",
        controls: [
          { name: "Size", from: "Size" },
          { type: "group", name: "Look", controls: [{ name: "Fill", from: "Fill" }, { name: "Wiggle", from: "Wobble", precision: 0 }] },
          { name: "Mode", from: "Mode" },
          { name: "Centre", from: "Centre" },
          { name: "Target", from: "Target" },
          { name: "On", from: "On" },
          { name: "Turn", from: "Turn", default: 0 },
          { type: "label", name: "Notes" },
          { type: "slider", name: "Extra", new: true },
        ],
      },
      OLD
    );
    if (!r.ok) throw new Error(r.problems.join("\n"));
    const c = r.spec.controls as any[];
    expect(c[0]).toMatchObject({ type: "slider", name: "Size", default: 250, slider_max: 500 });
    expect(c[1].controls[0]).toMatchObject({ type: "color", default: [1, 0.5, 0] });
    expect(c[1].controls[1]).toMatchObject({ type: "slider", name: "Wiggle", default: 5, slider_min: -20, slider_max: 200, precision: 0 });
    expect(c[1].controls[1].from).toBeUndefined();
    expect(c[2]).toMatchObject({ type: "popup", items: ["Soft", "Hard"], default: 2 });
    // [100, 25] in a 1920x1080 comp, in percent of the comp.
    expect(c[3]).toMatchObject({ type: "point", default: [5.2083, 2.3148] });
    expect(c[4]).toMatchObject({ type: "layer", default_self: true });
    expect(c[5]).toMatchObject({ type: "checkbox", default: true });
    expect(c[6]).toMatchObject({ type: "angle", default: 0 });
    expect(c[8]).toEqual({ type: "slider", name: "Extra" });
    expect(r.sources.map((s) => `${s.from}->${s.name}`)).toEqual(["Size->Size", "Fill->Fill", "Wobble->Wiggle", "Mode->Mode", "Centre->Centre", "Target->Target", "On->On", "Turn->Turn"]);
    expect(r.notes.join(" ")).toMatch(/Size: slider_max 500/);
    expect(normaliseRigEffect(r.spec).ok).toBe(true);
  });

  it("refuses what it can't place", () => {
    const fails = (controls: any[], inspect: Inspect = OLD) => {
      const r = fillConvertSpec({ name: "Rig", controls }, inspect);
      return r.ok ? "" : r.problems.join(" ");
    };
    expect(fails([{ name: "Nope" }])).toMatch(/no effect named "Nope"/);
    expect(fails([{ name: "Glow" }])).toMatch(/not an Expression Control/);
    expect(fails([{ type: "angle", name: "Size" }])).toMatch(/slider control, so the new one is a slider, not a angle/);
    expect(fails([{ name: "Size" }, { name: "Size 2", from: "Size" }])).toMatch(/already converted/);
    expect(fails([{ name: "X", new: true }])).toMatch(/needs a type/);
    expect(fails([{ type: "slider", name: "X", new: true, from: "Size" }])).toMatch(/no from/);
    expect(fails([{ type: "group", name: "G", from: "Size", controls: [] }])).toMatch(/don't apply to a group/);
    expect(fails([{ type: "label", name: "L", new: true }])).toMatch(/don't apply to a label/);
    expect(fails([{ type: "slider", name: "X", new: true }])).toMatch(/use ae_rig_effect_build/);
    expect(fails([{ name: "Size", valid_max: 100 }])).toMatch(/outside the valid range/);
    expect(fails([{ name: "Mode", items: ["Only"] }])).toMatch(/item 2, but the new popup has 1/);
    const noItems: Inspect = { ...OLD, effects: [{ index: 1, name: "Mode", match_name: "Pseudo/@@x", kind: "dropdown", value: 1 }] };
    expect(fails([{ name: "Mode" }], noItems)).toMatch(/give them in overrides/);
    const twice: Inspect = { ...OLD, effects: [OLD.effects[0], { ...OLD.effects[0], index: 2 }] };
    expect(fails([{ name: "Size" }], twice)).toMatch(/2 effects/);
    // A 3D point is read as one, and the spec says it can't go in yet.
    const r = fillConvertSpec({ name: "Rig", controls: [{ name: "Where", from: 'Where "3D"' }] }, OLD);
    expect(r.ok && normaliseRigEffect(r.spec).ok).toBe(false);
  });

  it("clamps a bright colour's default and says so; a point needs the comp's size for a default", () => {
    const hdr: Inspect = { ...OLD, comp: { ...COMP, width: 0 }, effects: [{ index: 1, name: "C", match_name: "ADBE Color Control", kind: "color", value: [2, 0.5, -1, 1] }, { index: 2, name: "P", match_name: "ADBE Point Control", kind: "point", value: [1, 1] }] };
    const r = fillConvertSpec({ name: "Rig", controls: [{ name: "C" }, { name: "P" }] }, hdr);
    if (!r.ok) throw new Error(r.problems.join(" "));
    expect((r.spec.controls[0] as any).default).toEqual([1, 0.5, 0]);
    expect((r.spec.controls[1] as any).default).toBeUndefined();
    expect(r.notes.join(" ")).toMatch(/clamped/);
  });
});

describe("ae_rig_effect_convert: a saved effect on another layer", () => {
  const saved = effectOf([{ type: "slider", name: "Size", valid_min: 0, valid_max: 1000 }, { type: "group", name: "Look", controls: [{ type: "slider", name: "Wiggle" }, { type: "popup", name: "Mode", items: ["Soft", "Hard"] }] }]);

  it("follows the recorded mapping, or the control names for one saved from a build", () => {
    const withMap = savedSources({ effect: saved, sources: [{ from: "Size", name: "Size" }, { from: "Wobble", name: "Wiggle" }] }, OLD);
    expect(withMap).toEqual({ ok: true, sources: [{ from: "Size", name: "Size", kind: "slider" }, { from: "Wobble", name: "Wiggle", kind: "slider" }] });
    const byName = savedSources({ effect: saved }, OLD);
    expect(byName).toEqual({ ok: true, sources: [{ from: "Size", name: "Size", kind: "slider" }, { from: "Mode", name: "Mode", kind: "dropdown" }] });
  });

  it("refuses what doesn't fit the saved definition", () => {
    const why = (sources: Array<{ from: string; name: string }> | undefined, inspect: Inspect = OLD) => {
      const r = savedSources({ effect: saved, sources }, inspect);
      return r.ok ? "" : r.problems.join(" ");
    };
    expect(why([{ from: "Gone", name: "Size" }])).toMatch(/No control named "Gone"/);
    expect(why([{ from: "Fill", name: "Size" }])).toMatch(/a color control, but the saved control "Size" is a slider/);
    expect(why([{ from: "Size", name: "Nope" }])).toMatch(/no control "Nope"/);
    expect(why([{ from: "Wobble", name: "Size" }])).toMatch(/from -20 to 150, outside the saved valid range 0 to 1000/);
    const far: Inspect = { ...OLD, effects: [{ ...OLD.effects[3], value: 3, items: ["a", "b", "c"] }] };
    expect(why([{ from: "Mode", name: "Mode" }], far)).toMatch(/item 3, but the saved popup "Mode" has 2/);
    expect(why(undefined, { ...OLD, effects: [] })).toMatch(/apply it with ae_rig_effect_build/);
  });
});

describe("ae_rig_effect_convert: the flow", () => {
  const args = { comp_id: 1, layer: { name: "Controls" }, name: "Hex Rig", sections: [{ controls: ["Size"] }, { name: "Look", controls: ["Wobble"] }], overrides: [{ control: "Wobble", name: "Wiggle" }] };

  function convertedEffect() {
    const g = sectionsToSpec(args.name, args.sections, args.overrides);
    if (!g.ok) throw new Error("grouping");
    const filled = fillConvertSpec(g.spec, OLD);
    if (!filled.ok) throw new Error("fill");
    const n = normaliseRigEffect(filled.spec);
    if (!n.ok) throw new Error("norm");
    return { effect: n.effect, sources: filled.sources };
  }

  it("a dry run plans in a few lines without writing a file or touching the project", async () => {
    const plan = {
      ok: true,
      refusals: [],
      references_count: 3,
      unresolved: [{ layer_name: "Hex 2", path: "Transform > Scale", line: 2, name: "Size", reason: "the variable \"c\" is assigned more than once", expression: "x" }],
      index_refs: [
        { layer_name: "Controls", path: "Effects > Glow > Radius", line: 1, index: 9, old_index: 9, new_index: 7, exists: true, certain: true, converted: false, shifts: true },
        { layer_name: "Controls", path: "x", line: 1, index: 1, certain: true, converted: true, shifts: false, exists: true },
      ],
      warnings: ["w"],
    };
    const { ctx, calls, dir } = fakeAe({ rigEffectInspect: [OLD], rigEffectConvertPlan: [plan] });
    const out: any = await tool("ae_rig_effect_convert").handler({ ...args, dry_run: true, expect: expectArg }, ctx);
    expect(out).toMatchObject({
      dry_run: true,
      ok: true,
      effect: "Hex Rig",
      controls: 2,
      sections: [{ name: null, controls: 1 }, { name: "Look", controls: 1 }],
      expressions_to_rewrite: 3,
      unresolved: [{ layer: "Hex 2", path: "Transform > Scale", line: 2, name: "Size", reason: 'the variable "c" is assigned more than once' }],
      index_refs: [{ layer: "Controls", path: "Effects > Glow > Radius", line: 1, index: 9, new_index: 7, exists: true }],
      left_loose: ["Fill", "Mode", "Centre", "Target", "On", "Turn", 'Where "3D"'],
      warnings: ["w"],
    });
    expect(out.notes.join(" ")).toMatch(/Size: slider_max 500/);
    expect(out.plan).toBeUndefined();
    expect(calls.map((c) => c.fn)).toEqual(["rigEffectInspect", "rigEffectConvertPlan"]);
    const sent = calls[1].args;
    expect(sent.layer).toEqual({ id: 7 });
    expect(sent.scope).toBe("project");
    expect(sent.expect).toEqual(expectArg);
    expect(sent.sources.map((s: any) => [s.from, s.param.name, s.param.index])).toEqual([["Size", "Size", 1], ["Wobble", "Wiggle", 3]]);
    expect(fs.existsSync(path.join(dir, "rig-effects"))).toBe(false);
  });

  it("a dry run lists the host's refusals, and everything with detail", async () => {
    const plan = { ok: false, refusals: [{ code: "locked", message: "Layer \"Controls\" is locked; unlock it first" }], references_count: 0 };
    const { ctx } = fakeAe({ rigEffectInspect: [OLD], rigEffectConvertPlan: [plan] });
    const out: any = await tool("ae_rig_effect_convert").handler({ ...args, dry_run: true, detail: true, expect: expectArg }, ctx);
    expect(out.ok).toBe(false);
    expect(out.refusals).toEqual(['Layer "Controls" is locked; unlock it first']);
    expect(out.plan).toEqual(plan);
    expect(out.spec.name).toBe("Hex Rig");
  });

  it("refuses a grouping that names nothing on the layer before any write", async () => {
    const { ctx, calls } = fakeAe({ rigEffectInspect: [OLD] });
    const out: any = await tool("ae_rig_effect_convert").handler({ comp_id: 1, layer: { index: 1 }, name: "R", sections: [{ controls: ["Missing"] }], expect: expectArg }, ctx);
    expect(out).toMatchObject({ ok: false, error: "bad_args" });
    expect(out.problems.join(" ")).toMatch(/no effect named "Missing"/);
    expect(calls.map((c) => c.fn)).toEqual(["rigEffectInspect"]);
  });

  it("converts, checks values, keys, expressions, the old controls and the rewritten references, and answers in counts", async () => {
    let mn = "";
    const { effect } = convertedEffect();
    const { ctx, calls } = fakeAe({
      rigEffectInspect: [OLD, OLD],
      rigEffectConvert: [
        (a: any) => {
          mn = a.effect.match_name;
          return {
            layer: { id: 7, index: 1, name: "Controls" },
            effect: { index: 8, name: "Hex Rig", match_name: mn },
            selection_restored: true,
            converted: [
              { from: "Size", to: "Size", index: 1, match_name: `${mn}-0001`, kind: "slider", keys_copied: 0, keys_dropped: 0, attrs_failed: 0, expression_set: "", expression_enabled: false },
              { from: "Wobble", to: "Wiggle", index: 3, match_name: `${mn}-0003`, kind: "slider", keys_copied: 3, keys_dropped: 0, attrs_failed: 0, expression_set: "wiggle(2, 1)", expression_enabled: true },
            ],
            removed: ["Size", "Wobble"],
            references_rewritten: 2,
            expressions_rewritten: 2,
            keys_copied: 3,
            touched: [
              { comp_id: 1, layer_id: 9, layer_name: "Hex", path: ["ADBE Transform Group", "ADBE Scale"], index_path: [2, 6], error_before: null },
              { comp_id: 2, layer_id: 4, layer_name: "Hex 2", path: ["ADBE Transform Group", "ADBE Opacity"], index_path: [2, 11], error_before: "was broken" },
            ],
            rewrite_failures: [],
            unresolved: [],
            index_refs: [],
            warnings: [],
          };
        },
      ],
      rigEffectState: [
        (a: any) => {
          const s = landed(effect, mn, LAYER, { Size: 250, Wiggle: 5 });
          s.effect!.params!.find((p) => p.name === "Wiggle")!.num_keys = 3;
          Object.assign(s.effect!.params!.find((p) => p.name === "Wiggle")!, { expression: "wiggle(2, 1)", expression_enabled: true });
          s.layer_effects = [{ index: 1, name: "Fill", match_name: "ADBE Color Control" }, { index: 8, name: "Hex Rig", match_name: mn }];
          s.touched = a.touched.map((t: any) => ({ comp_id: t.comp_id, layer_id: t.layer_id, path: t.path, found: true, error: t.comp_id === 2 ? "still broken" : null }));
          s.stale_refs = [];
          return s;
        },
      ],
    });
    const out: any = await tool("ae_rig_effect_convert").handler({ ...args, expect: expectArg }, ctx);
    expect(out.receipt.mismatches).toEqual([]);
    expect(out).toMatchObject({
      effect: { index: 8, name: "Hex Rig", match_name: mn },
      converted: 2,
      keys_copied: 3,
      expressions_moved: 1,
      expressions_rewritten: 2,
      removed: 2,
      sections: [{ name: null, controls: 1 }, { name: "Look", controls: 1 }],
      read_with: 'effect("Hex Rig")("Size")',
    });
    for (const k of ["failures", "expression_errors", "still_naming_old_controls", "unresolved", "index_refs", "touched", "converted_list"]) expect(out[k], k).toBeUndefined();
    expect(out.left_loose).toHaveLength(7);
    expect(out.receipt.before).toEqual({ layer: "Controls", effects: 10, expression_controls: 9 });
    expect(JSON.stringify(out).length).toBeLessThan(2000);
    expect(calls.map((c) => c.fn)).toEqual(["rigEffectInspect", "checkGuard", "rigEffectInspect", "rigEffectConvert", "rigEffectState"]);
    const w = calls.find((c) => c.fn === "rigEffectConvert")!.args;
    expect(w.ffx_path).toMatch(/Hex Rig\.ffx$/);
    expect(w.sources.map((s: any) => s.from)).toEqual(["Size", "Wobble"]);
    const st = calls.find((c) => c.fn === "rigEffectState")!.args;
    expect(st.scan_names).toEqual(["Size", "Wobble"]);
    // The read-back finds each touched property by the index path the host gave (adjusted for the removed controls).
    expect(st.touched).toEqual([
      { comp_id: 1, layer_id: 9, path: ["ADBE Transform Group", "ADBE Scale"], index_path: [2, 6] },
      { comp_id: 2, layer_id: 4, path: ["ADBE Transform Group", "ADBE Opacity"], index_path: [2, 11] },
    ]);
  });

  it("lists failures and new expression errors, at most ten each, with their totals", () => {
    const touched = Array.from({ length: 12 }, (_, i) => ({ comp_id: 1, layer_id: i, layer_name: `L${i}`, path: ["ADBE Transform Group", "ADBE Scale"], error_before: i === 0 ? "old" : null }));
    const after: EffectState = {
      effect: { found: true, name: "Hex Rig", params: [{ match_name: "x", name: "Wiggle", found: true, error: "bad moved expression" }] },
      touched: touched.map((t) => ({ comp_id: t.comp_id, layer_id: t.layer_id, path: t.path, found: true, error: "broken" })),
    };
    const errs = expressionErrors({ touched }, after, [{ from: "Wobble", name: "Wiggle", kind: "slider" }]);
    // The one that was broken before is not new; the moved expression's error counts.
    expect(errs).toHaveLength(12);
    expect(errs[0]).toEqual({ where: "L1 > ADBE Transform Group > ADBE Scale", error: "broken" });
    expect(errs[11]).toEqual({ where: "Hex Rig > Wiggle", error: "bad moved expression" });
    const out: Record<string, unknown> = {};
    putList(out, "expression_errors", errs, false);
    expect((out.expression_errors as unknown[]).length).toBe(LIST_CAP);
    expect(out.expression_errors_total).toBe(12);
  });

  it("names every way a convert can go wrong in the receipt", () => {
    const { effect, sources } = convertedEffect();
    const params = hostParams(effect, MN);
    const after = landed(effect, MN, LAYER, { Size: 250, Wiggle: 5 });
    const wig = after.effect!.params!.find((p) => p.name === "Wiggle")!;
    wig.num_keys = 1;
    wig.expression = "";
    after.effect!.params!.find((p) => p.name === "Size")!.expression = "time";
    after.layer_effects = [{ index: 1, name: "Wobble", match_name: "ADBE Slider Control" }];
    after.stale_refs = [{ layer_name: "Hex", path: "Transform > Scale", count: 2 }];
    after.touched = [
      { comp_id: 1, layer_id: 9, path: ["a"], found: true, error: "Effect missing" },
      { comp_id: 1, layer_id: 9, path: ["b"], found: false },
    ];
    const written = {
      converted: [{ from: "Wobble", to: "Wiggle", index: 3, match_name: `${MN}-0003`, kind: "slider", expression_set: "wiggle(2, 1)" }],
      touched: [
        { comp_id: 1, layer_id: 9, layer_name: "Hex", path: ["a"], error_before: null },
        { comp_id: 1, layer_id: 9, layer_name: "Hex", path: ["b"], error_before: null },
      ],
    };
    const m = convertMismatches(effect, MN, params, sources, OLD, after, written);
    expect(m.map((x) => x.path).sort()).toEqual([
      "expression_error.Hex > a",
      "params.Size.expression",
      "params.Wiggle.expression",
      "params.Wiggle.expression_enabled",
      "params.Wiggle.num_keys",
      "removed.Wobble",
      "stale_refs[0]",
      "touched[1]",
    ]);
    expect(convertMismatches(effect, MN, params, sources, OLD, null, {})).toEqual([]);
  });

  it("takes the stored preset back when the guard refuses", async () => {
    const { ctx, dir } = fakeAe({ rigEffectInspect: [OLD] }, { guardOk: false });
    await expect(tool("ae_rig_effect_convert").handler({ ...args, expect: expectArg }, ctx)).rejects.toBeInstanceOf(BridgeError);
    expect(fs.readdirSync(path.join(dir, "rig-effects"))).toEqual([]);
  });

  it("converts another layer with a saved effect: same match name, the recorded mapping, no spec", async () => {
    const dataDir = tmp();
    const { effect, sources } = convertedEffect();
    const target = saveTarget(undefined, dataDir, "Hex Rig", "global") as SaveTarget;
    writeSaved(target, encodeRigEffectFfx(effect, MN), { version: 1, name: "Hex Rig", match_name: MN, created: "", tool: "", effect, sources: sources.map((s) => ({ from: s.from, name: s.name })) });
    const { ctx, calls } = fakeAe({ rigEffectInspect: [OLD], rigEffectConvertPlan: [{ ok: true, references_count: 0 }] }, { dataDir });
    const out: any = await tool("ae_rig_effect_convert").handler({ comp_id: 1, layer: { index: 1 }, saved: "Hex Rig", dry_run: true, expect: expectArg }, ctx);
    expect(out).toMatchObject({ dry_run: true, ok: true, effect: "Hex Rig", controls: 2, from_saved: { name: "Hex Rig", scope: "global" } });
    const sent = calls[1].args;
    expect(sent.effect).toEqual({ name: "Hex Rig", match_name: MN });
    expect(sent.sources.map((s: any) => [s.from, s.param.name, s.param.match_name])).toEqual([["Size", "Size", `${MN}-0001`], ["Wobble", "Wiggle", `${MN}-0003`]]);
  });
});

// ---------- read ----------

describe("ae_rig_effect_read", () => {
  it("decodes a preset file without After Effects: sections by default, the spec with detail", async () => {
    const dir = tmp();
    const fx = effectOf(SPEC.controls);
    const file = path.join(dir, "Hex Rig.ffx");
    fs.writeFileSync(file, encodeRigEffectFfx(fx, MN));
    const { ctx, calls } = fakeAe({});
    const out: any = await tool("ae_rig_effect_read").handler({ ffx_path: file }, ctx);
    expect(calls).toEqual([]);
    expect(out.effects).toEqual([
      { match_name: MN, name: "Hex Rig", pseudo: true, controls: 4, sections: [{ name: null, controls: 1 }, { name: "Look", controls: 2 }, { name: null, controls: 1 }] },
    ]);
    const full: any = await tool("ae_rig_effect_read").handler({ ffx_path: file, detail: true }, ctx);
    expect(full.effects[0].spec).toEqual(fx);
    expect(full.effects[0].sections[1]).toEqual({ name: "Look", controls: ["Fill", "Outline"] });
  });

  it("refuses paths that are not an absolute, existing .ffx", async () => {
    const { ctx } = fakeAe({});
    const read = (p: string) => tool("ae_rig_effect_read").handler({ ffx_path: p }, ctx) as Promise<any>;
    expect(await read("relative.ffx")).toMatchObject({ ok: false, error: "bad_args" });
    expect(await read(path.join(tmp(), "x.txt"))).toMatchObject({ ok: false, error: "bad_args" });
    expect(await read(path.join(tmp(), "gone.ffx"))).toMatchObject({ ok: false, error: "not_found" });
    const d = tmp();
    fs.mkdirSync(path.join(d, "dir.ffx"));
    expect(await read(path.join(d, "dir.ffx"))).toMatchObject({ ok: false, error: "bad_args" });
  });

  it("reads an applied effect: real controls only, sections as build gives them, from the stored spec or AE's list", async () => {
    // How AE 26.3 lists SPEC's effect: flat, a group's start named and its end unnamed, the label a start and an end.
    const params = [
      { index: 1, name: "Size", path: [], value: 4, error: null },
      { index: 2, name: "Look", path: [], no_value: true, error: null },
      { index: 3, name: "Fill", path: [], value: [1, 0, 0, 1], error: "boom" },
      { index: 4, name: "Outline", path: [], value: 1, error: null },
      { index: 5, name: "", path: [], no_value: true, error: null },
      { index: 6, name: "v1", path: [], no_value: true, error: null },
      { index: 7, name: "", path: [], no_value: true, error: null },
      { index: 8, name: "Centre", path: [], value: [960, 540], error: null },
    ];
    const answer = { layer: LAYER, effect: { index: 2, name: "Hex Rig", match_name: MN, kind: null }, params };
    const { ctx, calls } = fakeAe({
      rigEffectRead: [answer, answer, answer, { layer: LAYER, effect: { index: 1, name: "Glow", match_name: "ADBE Glo2", kind: null }, params: [] }],
    });
    const expected = {
      controls: 4,
      sections: [{ name: null, controls: 1 }, { name: "Look", controls: 2 }, { name: null, controls: 1 }],
      read_with: 'effect("Hex Rig")("Size")',
      expression_errors: [{ control: "Fill", error: "boom" }],
    };
    // Not built here: the layout comes from AE's list.
    const fromAe: any = await tool("ae_rig_effect_read").handler({ comp_id: 1, layer: { index: 1 }, effect_name: "Hex Rig" }, ctx);
    expect(fromAe).toMatchObject({ ...expected, built_here: false });
    expect(fromAe.layout_note).toBeUndefined();
    expect(fromAe.params).toBeUndefined();
    expect(calls[0].args.effect).toEqual({ name: "Hex Rig" });
    // Built here: the same from the stored spec.
    storeEffect(ctx, effectOf(SPEC.controls), MN, Buffer.from("RIFX"), "test");
    const out: any = await tool("ae_rig_effect_read").handler({ comp_id: 1, layer: { index: 1 }, effect_name: "Hex Rig" }, ctx);
    expect(out).toMatchObject({ ...expected, built_here: true });
    const full: any = await tool("ae_rig_effect_read").handler({ comp_id: 1, layer: { index: 1 }, effect_name: "Hex Rig", detail: true }, ctx);
    expect(full.sections[1]).toEqual({ name: "Look", controls: ["Fill", "Outline"] });
    expect(full.params).toEqual(params);
    expect(full.stored_spec.name).toBe("Hex Rig");
    expect(full.stored_ffx_path).toMatch(/Hex Rig\.ffx$/);
    const other: any = await tool("ae_rig_effect_read").handler({ comp_id: 1, layer: { index: 1 }, effect_index: 1 }, ctx);
    expect(other).toMatchObject({ built_here: false, controls: 0, sections: [] });
    expect(calls[3].args.effect).toEqual({ index: 1 });
  });

  it("lists and reads the saved effects, beside the open project and global", async () => {
    const root = tmp();
    const dataDir = tmp();
    const proj = path.join(root, "Show.aep");
    const fx = effectOf(SPEC.controls);
    writeSaved(saveTarget(proj, dataDir, "Hex Rig", "project") as SaveTarget, encodeRigEffectFfx(fx, MN), { version: 1, name: "Hex Rig", match_name: MN, created: "t", tool: "", effect: fx });
    const { ctx, calls } = fakeAe({ status: [{ project_path: proj }, { project_path: proj }] }, { dataDir });
    const list: any = await tool("ae_rig_effect_read").handler({ list_saved: true }, ctx);
    expect(list.saved).toEqual([{ name: "Hex Rig", scope: "project", controls: 4, converted: false, created: "t" }]);
    const one: any = await tool("ae_rig_effect_read").handler({ saved: "Hex Rig" }, ctx);
    expect(one).toMatchObject({ saved: { name: "Hex Rig", scope: "project", match_name: MN }, effect: "Hex Rig", controls: 4 });
    expect(one.spec).toBeUndefined();
    expect(calls.map((c) => c.fn)).toEqual(["status", "status"]);
    // AE not answering: the global ones are still listed.
    const down = fakeAe({}, { dataDir });
    const g: any = await tool("ae_rig_effect_read").handler({ list_saved: true }, down.ctx);
    expect(g.saved).toEqual([]);
    expect(g.note).toMatch(/only the global saved effects/);
  });
});
