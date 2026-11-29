import { describe, expect, it } from "vitest";
import {
  compareVersions,
  DEFAULT_ACTION_TIMEOUT_MS,
  parseManifestText,
  skillNameFitsProduct,
  skillPrefixOf,
  validateManifest,
  type ManifestCheck,
} from "../src/products/manifest.js";

function gulp(): Record<string, unknown> {
  return {
    schema: 1,
    product: "fake_gulp",
    name: "Fake Gulp",
    version: "2.2.0",
    panel_extension_id: "london.chroma.fakegulp.panel",
    actions: [
      {
        name: "scan_folder",
        title: "Scan a folder",
        description: "Reads a folder of renders and reports the shots, passes and frame ranges it finds.",
        writes: false,
        timeout_ms: 60000,
        input_schema: {
          type: "object",
          properties: {
            folder: { type: "string" },
            depth: { type: "integer", minimum: 0, maximum: 6 },
            read_headers: { type: "boolean" },
          },
          required: ["folder"],
          additionalProperties: false,
        },
        output_schema: { type: "object", properties: { shots: { type: "array" } } },
      },
      {
        name: "import_shot",
        description: "Imports one shot.\nCreates the comp and bin.",
        writes: true,
        input_schema: {
          type: "object",
          properties: {
            folder: { type: "string" },
            passes: { type: "array", items: { type: "string" } },
            bin_mode: { enum: ["shot", "flat"] },
            fps: { type: "number", exclusiveMinimum: 0 },
            start_frame: { type: "integer", minimum: 0 },
            duration_frames: { type: "integer", minimum: 1 },
            bit_depth: { enum: ["recommended", "keep", 8, 16, 32] },
            depth_range: { type: "object", properties: { near: { type: "number" }, far: { type: "number" } } },
            online_only: { enum: ["skip_check", "download", "fail"] },
            dry_run: { type: "boolean" },
          },
          required: ["folder"],
          additionalProperties: false,
        },
      },
    ],
  };
}

function problemsOf(r: ManifestCheck): string[] {
  if (r.ok) throw new Error("expected a rejection, got ok");
  return r.problems;
}

function mutate(fn: (m: Record<string, any>) => void): ManifestCheck {
  const m = gulp();
  fn(m);
  return validateManifest(m);
}

describe("validateManifest: good manifests", () => {
  it("accepts a Gulp-like manifest and resolves defaults", () => {
    const r = validateManifest(gulp());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.product).toBe("fake_gulp");
    expect(r.manifest.actions.map((a) => a.name)).toEqual(["scan_folder", "import_shot"]);
    const [scan, imp] = r.manifest.actions;
    expect(scan.title).toBe("Scan a folder");
    expect(scan.timeout_ms).toBe(60000);
    expect(scan.writes).toBe(false);
    expect(scan.output_schema).toBeDefined();
    expect(imp.title).toBe("import_shot");
    expect(imp.timeout_ms).toBe(DEFAULT_ACTION_TIMEOUT_MS);
    expect(imp.output_schema).toBeUndefined();
    expect(imp.writes).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it("accepts zero actions with a warning", () => {
    const r = mutate((m) => (m.actions = []));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.warnings.join()).toMatch(/no actions/);
  });

  it("accepts exactly 100 actions and the timeout bounds", () => {
    const r = mutate((m) => {
      m.actions = Array.from({ length: 100 }, (_, i) => ({
        name: "a" + i,
        description: "d",
        writes: false,
        timeout_ms: i === 0 ? 1000 : 1_800_000,
        input_schema: { type: "object" },
      }));
    });
    expect(r.ok).toBe(true);
  });

  it("accepts description with newline and tab, 1024 chars, and a version like 2.2.0-beta.1+build5", () => {
    const r = mutate((m) => {
      m.version = "2.2.0-beta.1+build5";
      m.actions[0].description = "a\tb\nc" + "x".repeat(1019);
    });
    expect(r.ok).toBe(true);
  });

  it("ignores unknown fields anywhere", () => {
    const r = mutate((m) => {
      m.future = { a: 1 };
      m.actions[0].extra = [1, 2];
      m.actions[0].input_schema.vendor_hint = "x";
    });
    expect(r.ok).toBe(true);
  });

  it("collects notes for keywords it does not check", () => {
    const r = mutate((m) => {
      m.actions[0].input_schema.properties.folder.pattern = "^[A-Z]:";
      m.actions[0].input_schema.properties.depth = { oneOf: [{ type: "integer" }, { type: "null" }] };
      m.actions[1].input_schema.properties.passes = { $ref: "#/$defs/p" };
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const notes0 = r.manifest.actions[0].schema_notes.join("\n");
    expect(notes0).toMatch(/"pattern" is not checked by chroma-ae; the product checks it/);
    expect(notes0).toMatch(/"oneOf"/);
    expect(notes0).toMatch(/actions\[0\]\.input_schema\.properties\.folder/);
    expect(r.manifest.actions[1].schema_notes.join("\n")).toMatch(/"\$ref"/);
  });
});

describe("validateManifest: bad fields", () => {
  const cases: Array<[string, (m: Record<string, any>) => void, RegExp]> = [
    ["schema missing", (m) => delete m.schema, /schema must be the number 1/],
    ["schema is a string", (m) => (m.schema = "1"), /schema must be the number 1/],
    ["schema 0", (m) => (m.schema = 0), /schema must be the number 1/],
    ["schema 1.5", (m) => (m.schema = 1.5), /schema must be the number 1/],
    ["schema 2", (m) => (m.schema = 2), /made for a newer contract \(schema 2\); this chroma-ae speaks schema 1/],
    ["product missing", (m) => delete m.product, /product must be/],
    ["product upper case", (m) => (m.product = "Gulp"), /product must be/],
    ["product with a hyphen (vox-mark)", (m) => (m.product = "vox-mark"), /product must be/],
    ["product starts with a digit", (m) => (m.product = "1gulp"), /product must be/],
    ["product with a double underscore (no skill could fit it)", (m) => (m.product = "vox__mark"), /product must be/],
    ["product with a trailing underscore", (m) => (m.product = "gulp_"), /product must be/],
    ["product starting with an underscore", (m) => (m.product = "_gulp"), /product must be/],
    ["product too long", (m) => (m.product = "a".repeat(41)), /product must be/],
    ["product is a number", (m) => (m.product = 5), /product must be/],
    ["version missing", (m) => delete m.version, /version must be/],
    ["version too long", (m) => (m.version = "1".repeat(41)), /version must be/],
    ["version with spaces", (m) => (m.version = "2.2 beta"), /version must be/],
    ["version empty", (m) => (m.version = ""), /version must be/],
    ["name missing", (m) => delete m.name, /name must be/],
    ["name with a control character", (m) => (m.name = "Gu\u0007lp"), /name must be/],
    ["name too long", (m) => (m.name = "n".repeat(81)), /name must be/],
    ["panel_extension_id missing", (m) => delete m.panel_extension_id, /panel_extension_id must be/],
    ["panel_extension_id with a space", (m) => (m.panel_extension_id = "a b"), /panel_extension_id must be/],
    ["panel_extension_id starts with a dot", (m) => (m.panel_extension_id = ".a"), /panel_extension_id must be/],
    ["actions missing", (m) => delete m.actions, /actions must be an array/],
    ["actions an object", (m) => (m.actions = {}), /actions must be an array/],
    ["action not an object", (m) => (m.actions[1] = "x"), /actions\[1\] must be an object/],
    ["action name bad", (m) => (m.actions[1].name = "Import-Shot"), /actions\[1\]\.name must be/],
    ["action name missing", (m) => delete m.actions[0].name, /actions\[0\]\.name must be/],
    ["duplicate action names", (m) => (m.actions[1].name = "scan_folder"), /actions\[1\]\.name "scan_folder" duplicates actions\[0\]\.name/],
    ["title empty", (m) => (m.actions[0].title = ""), /actions\[0\]\.title must be/],
    ["title too long", (m) => (m.actions[0].title = "t".repeat(121)), /actions\[0\]\.title must be/],
    ["title with a control character", (m) => (m.actions[0].title = "a\nb"), /actions\[0\]\.title must be/],
    ["description missing", (m) => delete m.actions[0].description, /actions\[0\]\.description must be/],
    ["description empty", (m) => (m.actions[0].description = ""), /actions\[0\]\.description must be/],
    ["description over 1024", (m) => (m.actions[0].description = "d".repeat(1025)), /actions\[0\]\.description must be a string of 1-1024/],
    ["description with a control character", (m) => (m.actions[0].description = "a\u0000b"), /actions\[0\]\.description must not contain control/],
    ["description with a form feed", (m) => (m.actions[0].description = "a\fb"), /actions\[0\]\.description must not contain control/],
    ["writes missing", (m) => delete m.actions[0].writes, /actions\[0\]\.writes must be true or false/],
    ["writes a string", (m) => (m.actions[1].writes = "true"), /actions\[1\]\.writes must be true or false/],
    ["timeout_ms below range", (m) => (m.actions[1].timeout_ms = 999), /actions\[1\]\.timeout_ms must be an integer from 1000 to 1800000/],
    ["timeout_ms above range", (m) => (m.actions[1].timeout_ms = 1_800_001), /actions\[1\]\.timeout_ms must be an integer from 1000 to 1800000/],
    ["timeout_ms fractional", (m) => (m.actions[1].timeout_ms = 1500.5), /timeout_ms must be an integer/],
    ["timeout_ms a string", (m) => (m.actions[1].timeout_ms = "5000"), /timeout_ms must be an integer/],
    ["input_schema missing", (m) => delete m.actions[0].input_schema, /actions\[0\]\.input_schema is required/],
    ["input_schema root not an object", (m) => (m.actions[0].input_schema = []), /actions\[0\]\.input_schema: must be an object/],
    ["input_schema root type string", (m) => (m.actions[0].input_schema = { type: "string" }), /actions\[0\]\.input_schema\.type: the root must have type "object"/],
    ["bad enum", (m) => (m.actions[1].input_schema.properties.bin_mode = { enum: [] }), /actions\[1\]\.input_schema\.properties\.bin_mode\.enum/],
    ["boolean exclusiveMinimum", (m) => (m.actions[1].input_schema.properties.fps = { type: "number", exclusiveMinimum: true }), /properties\.fps\.exclusiveMinimum/],
    ["output_schema not an object", (m) => (m.actions[0].output_schema = "x"), /actions\[0\]\.output_schema must be an object/],
    ["output_schema is null", (m) => (m.actions[0].output_schema = null), /actions\[0\]\.output_schema must be an object/],
  ];

  for (const [label, fn, re] of cases) {
    it(`rejects: ${label}`, () => {
      const r = mutate(fn);
      expect(r.ok).toBe(false);
      expect(problemsOf(r).join("\n")).toMatch(re);
    });
  }

  it("has at least 25 distinct bad-field cases", () => {
    expect(cases.length).toBeGreaterThanOrEqual(25);
  });

  it("rejects a __proto__ property key in input_schema", () => {
    const m = gulp();
    (m.actions as any[])[0].input_schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}');
    expect(problemsOf(validateManifest(m)).join()).toMatch(/actions\[0\]\.input_schema\.properties: the key "__proto__"/);
  });

  it("rejects an input_schema nested deeper than 16", () => {
    const m = gulp();
    let cur: any = { type: "object" };
    const root = cur;
    for (let i = 0; i < 20; i++) {
      cur.properties = { n: { type: "object" } };
      cur = cur.properties.n;
    }
    (m.actions as any[])[0].input_schema = root;
    expect(problemsOf(validateManifest(m)).join()).toMatch(/actions\[0\]\.input_schema.*deeper than 16/);
  });

  it("rejects an output_schema nested deeper than 16 and one with more than 2000 nodes", () => {
    let deep: any = { type: "string" };
    for (let i = 0; i < 30; i++) deep = { type: "object", properties: { n: deep } };
    expect(problemsOf(mutate((m) => (m.actions[0].output_schema = deep))).join()).toMatch(/output_schema is nested deeper than 16/);
    const wide = { type: "object", properties: {} as Record<string, unknown> };
    for (let i = 0; i < 2100; i++) wide.properties["p" + i] = { type: "string" };
    expect(problemsOf(mutate((m) => (m.actions[0].output_schema = wide))).join()).toMatch(/output_schema has more than 2000 nodes/);
  });

  it("accepts a description with CRLF line breaks and tabs", () => {
    const r = mutate((m) => (m.actions[0].description = "Line one.\r\nLine two.\r\n\tIndented."));
    expect(r.ok).toBe(true);
  });

  it("rejects an input_schema whose unchecked keywords (default) nest deeper than 40 levels", () => {
    let deep: unknown = "x";
    for (let i = 0; i < 500_000; i++) deep = [deep];
    const r = mutate((m) => (m.actions[0].input_schema = { type: "object", properties: { a: { type: "array", default: deep } } }));
    expect(problemsOf(r).join()).toMatch(/actions\[0\]\.input_schema is nested deeper than 40 levels/);
    // a modest nesting is fine
    let ok: unknown = "x";
    for (let i = 0; i < 30; i++) ok = [ok];
    expect(mutate((m) => (m.actions[0].input_schema = { type: "object", properties: { a: { type: "array", default: ok } } })).ok).toBe(true);
  });

  it("rejects an input_schema with more than 20000 values in its examples", () => {
    const examples = Array.from({ length: 25_000 }, (_, i) => i);
    const r = mutate((m) => (m.actions[0].input_schema = { type: "object", examples }));
    expect(problemsOf(r).join()).toMatch(/actions\[0\]\.input_schema has more than 20000 values/);
  });

  it("rejects an input_schema with more than 2000 nodes", () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 2100; i++) props["p" + i] = { type: "string" };
    expect(problemsOf(mutate((m) => (m.actions[0].input_schema = { type: "object", properties: props }))).join()).toMatch(/more than 2000 nodes/);
  });

  it("rejects more than 100 actions", () => {
    const r = mutate((m) => {
      m.actions = Array.from({ length: 101 }, (_, i) => ({
        name: "a" + i,
        description: "d",
        writes: false,
        input_schema: { type: "object" },
      }));
    });
    expect(problemsOf(r).join()).toMatch(/actions has 101 entries \(max 100\)/);
  });

  it("rejects non-object roots", () => {
    for (const v of [null, undefined, 5, "x", [], [gulp()], true]) {
      const r = validateManifest(v);
      expect(r.ok).toBe(false);
      expect(problemsOf(r)).toEqual(["the manifest must be a JSON object"]);
    }
  });

  it("collects several problems at once, and rejects the whole manifest", () => {
    const r = mutate((m) => {
      m.version = "";
      m.actions[0].writes = 1;
      m.actions[1].timeout_ms = 5;
    });
    expect(problemsOf(r).length).toBe(3);
  });

  it("carries product and version on a rejection when readable", () => {
    const r = mutate((m) => (m.schema = 2));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.product).toBe("fake_gulp");
      expect(r.version).toBe("2.2.0");
    }
    const r2 = validateManifest({ schema: 1, product: 5, version: null });
    if (!r2.ok) {
      expect(r2.product).toBeUndefined();
      expect(r2.version).toBeUndefined();
    }
  });

  it("caps problems at 50", () => {
    const r = mutate((m) => {
      m.actions = Array.from({ length: 100 }, () => ({}));
    });
    expect(problemsOf(r).length).toBe(50);
  });

  it("never throws on hostile input", () => {
    const evil = {
      get schema(): number {
        throw new Error("boom");
      },
    };
    expect(() => validateManifest(evil)).not.toThrow();
    expect(validateManifest(evil).ok).toBe(false);
    const cyc: Record<string, unknown> = { ...gulp() };
    const act = { name: "a", description: "d", writes: false, input_schema: { type: "object" }, output_schema: {} as Record<string, unknown> };
    act.output_schema.self = act.output_schema;
    cyc.actions = [act];
    expect(() => validateManifest(cyc)).not.toThrow();
    expect(validateManifest(cyc).ok).toBe(false);
    // inherited fields are not read
    const inherited = Object.create(gulp());
    expect(validateManifest(inherited).ok).toBe(false);
  });

  it("does not read fields off the prototype of an action", () => {
    const m = gulp();
    (m.actions as any[])[0] = Object.create({ name: "a", description: "d", writes: false, input_schema: { type: "object" } });
    expect(validateManifest(m).ok).toBe(false);
  });
});

describe("parseManifestText", () => {
  it("parses good text", () => {
    expect(parseManifestText(JSON.stringify(gulp())).ok).toBe(true);
  });

  it("accepts one leading BOM", () => {
    expect(parseManifestText("﻿" + JSON.stringify(gulp())).ok).toBe(true);
    expect(parseManifestText("﻿﻿" + JSON.stringify(gulp())).ok).toBe(false);
  });

  it("reports a JSON syntax error as a problem", () => {
    for (const text of ["", "{", "{'a':1}", '{"a":1,}', "nope", "[1,2"]) {
      const r = parseManifestText(text);
      expect(r.ok).toBe(false);
      expect(problemsOf(r)[0]).toMatch(/^actions\.json is not valid JSON: /);
    }
  });

  it("rejects text over the size limit and non-strings, never throws", () => {
    expect(problemsOf(parseManifestText(" ".repeat(1_048_577) + "{}"))[0]).toMatch(/larger than/);
    expect(parseManifestText(undefined as unknown as string).ok).toBe(false);
    expect(parseManifestText("[".repeat(200_000)).ok).toBe(false);
  });

  it("validates a parsed non-object", () => {
    expect(problemsOf(parseManifestText("[]"))).toEqual(["the manifest must be a JSON object"]);
    expect(problemsOf(parseManifestText("null"))).toEqual(["the manifest must be a JSON object"]);
  });

  it("a __proto__ key in the JSON text is a plain own key, not the prototype", () => {
    const text = JSON.stringify(gulp()).replace('"schema":1', '"__proto__":{"polluted":true},"schema":1');
    const r = parseManifestText(text);
    expect(r.ok).toBe(true);
    expect(({} as any).polluted).toBeUndefined();
  });
});

describe("compareVersions", () => {
  it("compares dotted numbers numerically", () => {
    expect(compareVersions("2.10.0", "2.9.1")).toBeGreaterThan(0);
    expect(compareVersions("2.9.1", "2.10.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("10", "9")).toBeGreaterThan(0);
    expect(compareVersions("1.2.3", "1.2.4")).toBeLessThan(0);
  });

  it("treats missing parts as 0", () => {
    expect(compareVersions("2.2", "2.2.0")).toBe(0);
    expect(compareVersions("2", "2.0.0.0")).toBe(0);
    expect(compareVersions("2.2.1", "2.2")).toBeGreaterThan(0);
  });

  it("sorts a pre-release before its release", () => {
    expect(compareVersions("2.2.0-beta.1", "2.2.0")).toBeLessThan(0);
    expect(compareVersions("2.2.0", "2.2.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("2.2.0-beta.2", "2.2.0-beta.10")).toBeLessThan(0);
    expect(compareVersions("2.2.0-alpha", "2.2.0-beta")).toBeLessThan(0);
    expect(compareVersions("2.2.0-1", "2.2.0-beta")).toBeLessThan(0);
    expect(compareVersions("2.2.0-beta", "2.2.0-beta.1")).toBeLessThan(0);
    expect(compareVersions("2.2.0-rc.1", "2.1.9")).toBeGreaterThan(0);
  });

  it("ignores build metadata and compares non-numeric parts as strings", () => {
    expect(compareVersions("2.2.0+a", "2.2.0+b")).toBe(0);
    expect(compareVersions("1.a", "1.b")).toBeLessThan(0);
    expect(compareVersions("1.0.0", "1.x")).toBeLessThan(0);
    expect(compareVersions("99999999999999999999", "100000000000000000000")).toBeLessThan(0);
    expect(compareVersions("01.2", "1.2")).toBe(0);
  });

  it("never throws", () => {
    expect(() => compareVersions("", "")).not.toThrow();
    expect(compareVersions("", "")).toBe(0);
    expect(() => compareVersions(undefined as unknown as string, null as unknown as string)).not.toThrow();
  });
});

describe("skillPrefixOf and skillNameFitsProduct", () => {
  it("maps underscores to hyphens", () => {
    expect(skillPrefixOf("fake_gulp")).toBe("fake-gulp");
    expect(skillPrefixOf("gulp")).toBe("gulp");
    expect(skillPrefixOf("vox_mark_pro")).toBe("vox-mark-pro");
  });

  it("accepts the prefix and prefix-anything, rejects lookalikes", () => {
    expect(skillNameFitsProduct("fake-gulp", "fake_gulp")).toBe(true);
    expect(skillNameFitsProduct("fake-gulp-import-shot", "fake_gulp")).toBe(true);
    expect(skillNameFitsProduct("fake-gulpx", "fake_gulp")).toBe(false);
    expect(skillNameFitsProduct("gulp-x", "fake_gulp")).toBe(false);
    expect(skillNameFitsProduct("fake-gul", "fake_gulp")).toBe(false);
    expect(skillNameFitsProduct("fake_gulp", "fake_gulp")).toBe(false);
    expect(skillNameFitsProduct("vox-mark-guide", "vox_mark")).toBe(true);
    expect(skillNameFitsProduct("", "gulp")).toBe(false);
    expect(skillNameFitsProduct("gulp", "")).toBe(false);
  });
});
