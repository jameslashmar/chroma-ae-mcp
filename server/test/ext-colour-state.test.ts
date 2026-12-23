/**
 * Colour state and EXR/HDR warnings: the pure functions, the ae_project_settings read
 * shape, ae_import_assets (fake bridge) and projectsettings.jsx's ocio_config_path
 * (under node:vm against fake-ae). Nothing here touches After Effects.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { SettingsStore } from "../src/settings.js";
import type { ToolContext } from "../src/tools/common.js";
import { AeImportAssetsSchema, assetDeps, assetsTools } from "../src/tools/ext/assets.js";
import { colourState, colourWarnings, loadOcioRules, parseOcioFileRules, type ColourState } from "../src/tools/ext/colour-state.js";
import { AeProjectSettingsSchema, projectsettingsTools, type ProjectSettingsInfo } from "../src/tools/ext/projectsettings.js";
import { FakeProject, loadHost } from "./support/fake-ae.js";

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
assetDeps.settleMs = 100;

const V2 = `ocio_profile_version: 2
roles:
  reference: ACES2065-1
  scene_linear: ACEScg
  default: sRGB
file_rules:
  - !<Rule> {name: ColorSpaceNamePathSearch}
  - !<Rule> {name: Exr, extension: "exr", pattern: "*", colorspace: "ACEScg"}
  - !<Rule> {name: Quoted, pattern: "a, b*", colorspace: "Rec.709 - Display, x"}
  - !<Rule> {name: Default, colorspace: ACES2065-1}
displays:
  sRGB: {}
`;

const V1 = `ocio_profile_version: 1
roles:
  scene_linear: lin_srgb
colorspaces:
  - !<ColorSpace>
    name: lin_srgb
`;

describe("parseOcioFileRules", () => {
  it("reads scene_linear, the Default rule and extension rules of a v2 config", () => {
    const r = parseOcioFileRules(V2);
    expect(r.scene_linear).toBe("ACEScg");
    expect(r.default_rule).toBe("ACES2065-1");
    expect(r.rules).toEqual([
      { name: "Exr", colorspace: "ACEScg", extension: "exr", pattern: "*" },
      { name: "Quoted", colorspace: "Rec.709 - Display, x", pattern: "a, b*" },
      { name: "Default", colorspace: "ACES2065-1" },
    ]);
  });

  it("keeps commas inside quotes, tolerates CRLF, comments and quoted roles", () => {
    const text = '# top\r\nroles:\r\n  scene_linear: "ACEScg"  # note\r\nfile_rules:\r\n  - !<Rule> {name: "Default", colorspace: "A, B"}\r\n';
    const r = parseOcioFileRules(text);
    expect(r.scene_linear).toBe("ACEScg");
    expect(r.default_rule).toBe("A, B");
  });

  it("a v1 config has no file rules; missing roles leave scene_linear out", () => {
    expect(parseOcioFileRules(V1)).toEqual({ scene_linear: "lin_srgb", rules: [] });
    const noRoles = parseOcioFileRules("file_rules:\n  - !<Rule> {name: Default, colorspace: raw}\n");
    expect(noRoles.scene_linear).toBeUndefined();
    expect(noRoles.default_rule).toBe("raw");
    expect(parseOcioFileRules("")).toEqual({ rules: [] });
    expect(parseOcioFileRules("garbage { : ,\n  - nonsense\n")).toEqual({ rules: [] });
  });
});

describe("loadOcioRules", () => {
  it("reads a small file, caps the rules at 40, and gives null for anything unreadable", () => {
    const dir = tempDir("chroma-ocio-");
    const f = path.join(dir, "config.ocio");
    fs.writeFileSync(f, V2);
    expect(loadOcioRules(f)?.default_rule).toBe("ACES2065-1");
    const many = "file_rules:\n" + Array.from({ length: 60 }, (_, i) => `  - !<Rule> {name: r${i}, colorspace: c${i}}`).join("\n") + "\n";
    const g = path.join(dir, "many.ocio");
    fs.writeFileSync(g, many);
    const m = loadOcioRules(g)!;
    expect(m.rules).toHaveLength(40);
    expect(m.rules_truncated).toBe(true);
    expect(loadOcioRules(dir)).toBeNull();
    expect(loadOcioRules(path.join(dir, "nope.ocio"))).toBeNull();
    expect(loadOcioRules(undefined)).toBeNull();
    const big = path.join(dir, "big.ocio");
    fs.writeFileSync(big, Buffer.alloc(4 * 1024 * 1024 + 1, 32));
    expect(loadOcioRules(big)).toBeNull();
  });
});

describe("colourState", () => {
  const base = { bits_per_channel: 32, working_space: "", linearize_working_space: true };
  const withProbed = (found: Record<string, unknown>, extra: object = {}) => colourState({ ...base, ...extra, probed: { found } });

  it("takes the engine from colorManagementSystem when it is a number", () => {
    expect(withProbed({ colorManagementSystem: 1 }).engine).toBe("ocio");
    expect(withProbed({ colorManagementSystem: 1 }, { working_space: "sRGB IEC61966-2.1" }).engine).toBe("ocio");
    expect(withProbed({ colorManagementSystem: 0 }, { working_space: "sRGB IEC61966-2.1" }).engine).toBe("adobe");
    expect(withProbed({ colorManagementSystem: 0 }).engine).toBe("off");
    expect(withProbed({ colorManagementSystem: 7 }).engine).toBe("unknown");
    expect(withProbed({ colorManagementSystem: "1" }).engine).toBe("unknown");
  });

  it("reads After Effects' 'None' working space as off (AE 27.0.1 reads it back as 'None', not '')", () => {
    expect(withProbed({ colorManagementSystem: 0 }, { working_space: "None" }).engine).toBe("off");
    expect(withProbed({}, { working_space: "None" }).engine).toBe("off");
    expect(withProbed({ colorManagementSystem: 1 }, { working_space: "None" }).engine).toBe("ocio");
  });

  it("falls back to the working space when the member is absent, and never guesses OCIO from profile names", () => {
    expect(withProbed({}, { working_space: "ACEScg" }).engine).toBe("adobe");
    expect(withProbed({}).engine).toBe("off");
    expect(colourState({ probed: { found: {} } }).engine).toBe("unknown");
    expect(colourState({}).engine).toBe("unknown");
    expect(withProbed({ colorManagementSystem: 0 }, { working_space: undefined }).engine).toBe("unknown");
  });

  it("carries the config name, the resolved path and the values", () => {
    const s = withProbed({ colorManagementSystem: 1, ocioConfigurationFile: "ACES 1.2" }, { ocio_config_path: "C:/x/config.ocio" });
    expect(s).toEqual({
      engine: "ocio",
      ocio_config: "ACES 1.2",
      ocio_config_path: "C:/x/config.ocio",
      working_space: "",
      bits_per_channel: 32,
      linearize_working_space: true,
    });
    expect(colourState({}).bits_per_channel).toBeNull();
  });
});

describe("colourWarnings", () => {
  const st = (over: Partial<ColourState> = {}): ColourState => ({
    engine: "adobe",
    working_space: "sRGB IEC61966-2.1",
    bits_per_channel: 32,
    linearize_working_space: true,
    ...over,
  });
  const codes = (w: Array<{ code: string }>) => w.map((x) => x.code);
  const v2 = parseOcioFileRules(V2);

  it("is empty when no file is an EXR or HDR", () => {
    expect(colourWarnings(st({ bits_per_channel: 8 }), null, ["C:/a/b.png", "c.mov", "d.exr.txt"])).toEqual([]);
    expect(colourWarnings(st(), null, [])).toEqual([]);
  });

  it("warns that 8 and 16 bit clip EXR and HDR values, and not at 32", () => {
    for (const bits of [8, 16]) {
      const w = colourWarnings(st({ bits_per_channel: bits }), null, ["C:/r/shot_0001.EXR"]);
      expect(w[0]).toMatchObject({ code: "bit_depth_clips_float", severity: "warn" });
      expect(w[0].message).toContain("32 bits per channel");
    }
    expect(codes(colourWarnings(st(), null, ["a.hdr"]))).not.toContain("bit_depth_clips_float");
    expect(codes(colourWarnings(st(), null, [".exr"]))).toEqual(["adobe_profile_not_set_by_script"]);
  });

  it("OCIO with rules: warn when Default differs from scene_linear, info when equal, and mentions an exr rule", () => {
    const w = colourWarnings(st({ engine: "ocio" }), v2, ["a.exr"]);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ code: "ocio_default_rule", severity: "warn" });
    expect(w[0].message).toContain("ACES2065-1");
    expect(w[0].message).toContain("ACEScg");
    expect(w[0].message).toContain("reported to use the Default rule");
    expect(w[0].message).toContain("Interpret Footage > Color");
    const same = colourWarnings(st({ engine: "ocio" }), { scene_linear: "ACEScg", default_rule: "acescg", rules: [] }, ["a.exr"]);
    expect(same[0]).toMatchObject({ code: "ocio_default_rule", severity: "info" });
    expect(same[0].message).not.toContain("reported to use the Default rule");
    const noRole = colourWarnings(st({ engine: "ocio" }), { default_rule: "raw", rules: [] }, ["a.exr"]);
    expect(noRole[0]).toMatchObject({ code: "ocio_default_rule", severity: "info" });
  });

  it("OCIO whose config could not be read: ocio_rule_unknown, also for a config without a Default rule", () => {
    for (const rules of [null, { rules: [] }, parseOcioFileRules(V1)]) {
      const w = colourWarnings(st({ engine: "ocio" }), rules, ["a.exr"]);
      expect(w).toHaveLength(1);
      expect(w[0]).toMatchObject({ code: "ocio_rule_unknown", severity: "info" });
      expect(w[0].message).toContain("file rules");
    }
  });

  it("adobe, off and unknown each give one info note", () => {
    const a = colourWarnings(st(), null, ["a.exr"]);
    expect(a).toEqual([expect.objectContaining({ code: "adobe_profile_not_set_by_script", severity: "info" })]);
    expect(a[0].message).toContain("sRGB IEC61966-2.1");
    expect(a[0].message).toContain("not from the MCP");
    const off = colourWarnings(st({ engine: "off", working_space: "" }), null, ["a.hdr"]);
    expect(off).toEqual([expect.objectContaining({ code: "colour_management_off", severity: "info" })]);
    const unk = colourWarnings(st({ engine: "unknown", working_space: null }), null, ["a.exr"]);
    expect(unk).toEqual([expect.objectContaining({ code: "colour_state_unknown", severity: "info" })]);
  });

  it("keeps the wording true: undocumented behaviour is only ever 'reported'", () => {
    const all = [
      ...colourWarnings(st({ engine: "ocio" }), v2, ["a.exr"]),
      ...colourWarnings(st({ engine: "ocio" }), null, ["a.exr"]),
    ];
    for (const w of all) {
      expect(w.message).not.toMatch(/After Effects (assigns|gives|sets)/);
      expect(w.message).toMatch(/reported/);
    }
  });
});

// ---------- fake bridge ----------

function fakeBridge(handlers: Record<string, (args: any) => unknown>, project = "<unsaved>") {
  const calls: Array<{ fn: string; args: any }> = [];
  const dataDir = tempDir("chroma-colour-data-");
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(dataDir, "quarantine.json"));
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
      calls.push({ fn, args });
      if (fn === "checkGuard") return { ok: true, result: { ok: true, project_path: project, comp_is_valid: true }, durationMs: 1 };
      if (fn === "status") return { ok: true, result: { project_path: project }, durationMs: 1 };
      const h = handlers[fn];
      if (!h) throw new Error(`Unexpected script: ${script}`);
      return { ok: true, result: h(args), durationMs: 1 };
    },
    queue,
    quarantine,
  });
  const settings = new SettingsStore(path.join(dataDir, "settings.json"));
  const ctx: ToolContext = { bridge: host, queue, quarantine, settings, dataDir };
  return { ctx, calls };
}

const info = (extra: Partial<ProjectSettingsInfo> = {}): ProjectSettingsInfo => ({
  bits_per_channel: 16,
  working_space: "",
  list_color_profiles: [],
  available_gpu_types: [],
  probed: { found: {}, not_found: [] },
  unreadable: [],
  ...extra,
});

describe("ae_project_settings read: colour", () => {
  const tool = projectsettingsTools[0];

  it("adds colour and ocio_file_rules for an OCIO config Node can read", async () => {
    const dir = tempDir("chroma-ocio-cfg-");
    const cfg = path.join(dir, "config.ocio");
    fs.writeFileSync(cfg, V2);
    const { ctx, calls } = fakeBridge({
      projectsettingsRead: () => info({ probed: { found: { colorManagementSystem: 1, ocioConfigurationFile: "ACES 1.2" }, not_found: [] }, ocio_config_path: cfg }),
    });
    const out: any = await tool.handler(AeProjectSettingsSchema.parse({}), ctx);
    expect(calls.map((c) => c.fn)).toEqual(["projectsettingsRead"]);
    expect(out.ok).toBe(true);
    expect(out.colour).toMatchObject({ engine: "ocio", ocio_config: "ACES 1.2", ocio_config_path: cfg, bits_per_channel: 16, working_space: "" });
    expect(out.ocio_file_rules).toMatchObject({ scene_linear: "ACEScg", default_rule: "ACES2065-1" });
    expect(out.ocio_file_rules.rules.length).toBeLessThanOrEqual(40);
  });

  it("leaves ocio_file_rules out without a path, with an unreadable path, or when the engine is not OCIO", async () => {
    for (const extra of [{}, { ocio_config_path: path.join(os.tmpdir(), "chroma-no-such-config.ocio") }]) {
      const { ctx } = fakeBridge({ projectsettingsRead: () => info({ working_space: "sRGB IEC61966-2.1", ...extra }) });
      const out: any = await tool.handler(AeProjectSettingsSchema.parse({}), ctx);
      expect(out.colour.engine).toBe("adobe");
      expect("ocio_file_rules" in out).toBe(false);
    }
  });
});

// ---------- ae_import_assets ----------

describe("ae_import_assets: colour", () => {
  const importTool = assetsTools[0];

  function bridgeFor(projectPath: string, colourRead: () => unknown) {
    const state = { footage: [] as string[] };
    return fakeBridge(
      {
        footagePaths: () => ({ project_path: projectPath, paths: state.footage }),
        projectsettingsRead: colourRead,
        importAssets: (a) => {
          const imported = a.items.map((it: any, i: number) => ({ path: it.path, item_id: 100 + i, name: path.basename(it.path), type: "Footage", sequence: it.sequence }));
          state.footage.push(...imported.map((i: any) => i.path));
          return { bin_id: 1, imported, failed: [], not_attempted: 0, not_attempted_paths: [] };
        },
        assetBinContents: () => ({ items: state.footage.map((p, i) => ({ item_id: i, bin: "_Assets/", name: path.basename(p), path: p })) }),
      },
      projectPath
    );
  }
  const root = () => {
    const r = tempDir("chroma-colour-imp-");
    for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(r, `shot_${String(i).padStart(4, "0")}.exr`), "x");
    fs.writeFileSync(path.join(r, "m.mov"), "x");
    fs.writeFileSync(path.join(r, "p.png"), "x");
    return r;
  };
  const parse = (r: string, extra: object) => AeImportAssetsSchema.parse({ allow_writing: true, expect: { project_path: path.join(r, "Show.aep") }, ...extra });

  it("an import with an EXR adds colour, from one extra read-only host call", async () => {
    const r = root();
    const { ctx, calls } = bridgeFor(path.join(r, "Show.aep"), () => info({ bits_per_channel: 16, probed: { found: { colorManagementSystem: 0 }, not_found: [] }, working_space: "sRGB IEC61966-2.1" }));
    const out: any = await importTool.handler(parse(r, { paths: [path.join(r, "shot_0001.exr"), path.join(r, "m.mov")] }), ctx);
    expect(out.summary).toMatchObject({ imported: 2 });
    expect(calls.filter((c) => c.fn === "projectsettingsRead")).toHaveLength(1);
    expect(out.colour).toMatchObject({ engine: "adobe", working_space: "sRGB IEC61966-2.1", bits_per_channel: 16 });
    expect(out.colour.warnings.map((w: any) => w.code)).toEqual(["bit_depth_clips_float", "adobe_profile_not_set_by_script"]);
  });

  it("a dry run with an EXR carries colour too and writes nothing", async () => {
    const r = root();
    const { ctx, calls } = bridgeFor(path.join(r, "Show.aep"), () => info({ bits_per_channel: 32, working_space: "" }));
    const out: any = await importTool.handler(parse(r, { paths: [path.join(r, "shot_0001.exr")], dry_run: true }), ctx);
    expect(out.dry_run).toBe(true);
    expect(out.colour.engine).toBe("off");
    expect(calls.some((c) => c.fn === "importAssets")).toBe(false);
  });

  it("an OCIO project with a readable config reports the Default rule against scene_linear", async () => {
    const r = root();
    const cfg = path.join(r, "config.ocio");
    fs.writeFileSync(cfg, V2);
    const { ctx } = bridgeFor(path.join(r, "Show.aep"), () =>
      info({ bits_per_channel: 32, probed: { found: { colorManagementSystem: 1, ocioConfigurationFile: "ACES 1.2" }, not_found: [] }, ocio_config_path: cfg })
    );
    const out: any = await importTool.handler(parse(r, { paths: [path.join(r, "shot_0001.exr")] }), ctx);
    expect(out.colour.ocio_config).toBe("ACES 1.2");
    expect(out.colour.warnings.map((w: any) => [w.code, w.severity])).toEqual([["ocio_default_rule", "warn"]]);
  });

  it("no EXR or HDR makes no extra host call and adds no colour", async () => {
    const r = root();
    const { ctx, calls } = bridgeFor(path.join(r, "Show.aep"), () => {
      throw new Error("must not be read");
    });
    const out: any = await importTool.handler(parse(r, { paths: [path.join(r, "m.mov"), path.join(r, "p.png")] }), ctx);
    expect(out.summary).toMatchObject({ imported: 2 });
    expect(out.colour).toBeUndefined();
    expect(calls.some((c) => c.fn === "projectsettingsRead")).toBe(false);
  });

  it("a failing colour read still imports and says so", async () => {
    const r = root();
    const { ctx, calls } = bridgeFor(path.join(r, "Show.aep"), () => {
      throw new Error("host boom");
    });
    const out: any = await importTool.handler(parse(r, { paths: [path.join(r, "shot_0001.exr")] }), ctx);
    expect(out.ok).toBe(true);
    expect(out.summary).toMatchObject({ imported: 1, failed: 0 });
    expect(calls.some((c) => c.fn === "importAssets")).toBe(true);
    expect(out.colour.error).toMatch(/could not be read/);
    expect(out.colour.warnings).toBeUndefined();
  });
});

// ---------- host: ocio_config_path ----------

class FakeEntry {
  constructor(public fsName: string) {}
  get name() {
    return encodeURI(path.basename(this.fsName));
  }
}

function colourScene(startup: string | null, ocioValue: unknown) {
  const project = new FakeProject();
  if (ocioValue !== undefined) (project as any).ocioConfigurationFile = ocioValue;
  const host = loadHost(project, ["projectsettings.jsx"]);
  class FFolder extends FakeEntry {
    static startup: FFolder | null = startup === null ? null : new FFolder(startup);
    static appPackage: FFolder | null = null;
    get exists() {
      return fs.existsSync(this.fsName) && fs.statSync(this.fsName).isDirectory();
    }
    getFiles(filter: (f: unknown) => boolean) {
      return fs
        .readdirSync(this.fsName)
        .map((n) => (fs.statSync(path.join(this.fsName, n)).isDirectory() ? new FFolder(path.join(this.fsName, n)) : new FakeEntry(path.join(this.fsName, n))))
        .filter(filter);
    }
  }
  host.G.Folder = FFolder;
  return { project, ...host };
}

describe("projectsettings.jsx: ocio_config_path", () => {
  it("finds a config that ships with AE by its name, first *.ocio in the folder, with a URI-encoded name", () => {
    const install = tempDir("chroma-ae-install-");
    const cfgDir = path.join(install, "Support Files", "OpenColorIO-Configs", "ACES 1.2");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, "b config.ocio"), "x");
    fs.writeFileSync(path.join(cfgDir, "a config.ocio"), "x");
    fs.writeFileSync(path.join(cfgDir, "readme.txt"), "x");
    const { A, undo } = colourScene(install, "ACES%201.2");
    const r = A.projectsettingsRead({});
    expect(r.ocio_config_path).toBe(path.join(cfgDir, "a config.ocio"));
    expect(r.probed.found.ocioConfigurationFile).toBe("ACES%201.2");
    expect(undo.begun).toBe(0);
  });

  it("finds it under Resources beside a macOS-style startup folder", () => {
    const app = tempDir("chroma-ae-app-");
    const macos = path.join(app, "Contents", "MacOS");
    const cfgDir = path.join(app, "Contents", "Resources", "OpenColorIO-Configs", "ACES 1.2");
    fs.mkdirSync(macos, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, "config.ocio"), "x");
    const { A } = colourScene(macos, "ACES 1.2");
    expect(A.projectsettingsRead({}).ocio_config_path).toBe(path.join(cfgDir, "config.ocio"));
  });

  it("uses the value itself when it names an existing file", () => {
    const dir = tempDir("chroma-ocio-own-");
    const own = path.join(dir, "custom.ocio");
    fs.writeFileSync(own, "x");
    const { A } = colourScene(null, own);
    expect(A.projectsettingsRead({}).ocio_config_path).toBe(own);
  });

  it("leaves it out when nothing resolves, when the member is absent, or when the name tries to climb out", () => {
    const install = tempDir("chroma-ae-install-");
    fs.mkdirSync(path.join(install, "OpenColorIO-Configs"), { recursive: true });
    expect("ocio_config_path" in colourScene(install, "Missing Config").A.projectsettingsRead({})).toBe(false);
    expect("ocio_config_path" in colourScene(install, undefined).A.projectsettingsRead({})).toBe(false);
    expect("ocio_config_path" in colourScene(install, "").A.projectsettingsRead({})).toBe(false);
    expect("ocio_config_path" in colourScene(install, "..").A.projectsettingsRead({})).toBe(false);
    expect("ocio_config_path" in colourScene(install, path.join(install, "nope.ocio")).A.projectsettingsRead({})).toBe(false);
    expect("ocio_config_path" in colourScene(null, 7).A.projectsettingsRead({})).toBe(false);
  });

  it("a Folder that throws never fails the read", () => {
    const { A, G } = colourScene("/x", "ACES 1.2");
    G.Folder = function () {
      throw new Error("no folder");
    };
    const r = A.projectsettingsRead({});
    expect("ocio_config_path" in r).toBe(false);
    expect(r.list_color_profiles).toEqual([]);
  });
});
