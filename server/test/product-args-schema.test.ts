import { describe, expect, it } from "vitest";
import { checkInputSchema, validateArgs, type JsonSchema } from "../src/products/args-schema.js";

const scanSchema: JsonSchema = {
  type: "object",
  properties: {
    folder: { type: "string", description: "Folder to scan" },
    depth: { type: "integer", minimum: 0, maximum: 6, default: 2 },
    read_headers: { type: "boolean" },
  },
  required: ["folder"],
  additionalProperties: false,
};

const importSchema: JsonSchema = {
  type: "object",
  properties: {
    folder: { type: "string" },
    depth: { type: "integer", minimum: 0, maximum: 6 },
    passes: { type: "array", items: { type: "string" } },
    comp_name: { type: "string" },
    bin_name: { type: "string" },
    bin_mode: { enum: ["shot", "flat"] },
    fps: { type: "number", exclusiveMinimum: 0 },
    start_frame: { type: "integer", minimum: 0 },
    duration_frames: { type: "integer", minimum: 1 },
    bit_depth: { enum: ["recommended", "keep", 8, 16, 32] },
    depth_range: {
      type: "object",
      properties: { near: { type: "number" }, far: { type: "number" } },
      required: ["near", "far"],
      additionalProperties: false,
    },
    use_proxies: { type: "boolean" },
    online_only: { enum: ["skip_check", "download", "fail"] },
    dry_run: { type: "boolean" },
  },
  required: ["folder"],
  additionalProperties: false,
};

describe("checkInputSchema: accepts the real shapes", () => {
  it("accepts scan_folder and import_shot with no problems or notes", () => {
    expect(checkInputSchema(scanSchema)).toEqual({ problems: [], notes: [] });
    expect(checkInputSchema(importSchema)).toEqual({ problems: [], notes: [] });
  });

  it("accepts an empty object schema, annotations, type arrays, and additionalProperties as a schema", () => {
    expect(checkInputSchema({ type: "object" }).problems).toEqual([]);
    const r = checkInputSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      $id: "x",
      $comment: "c",
      type: "object",
      title: "T",
      description: "D",
      examples: [{}],
      properties: { a: { type: ["string", "null"], format: "uri", deprecated: true, readOnly: true } },
      additionalProperties: { type: "number" },
    });
    expect(r).toEqual({ problems: [], notes: [] });
  });
});

describe("checkInputSchema: problems", () => {
  const bad = (schema: unknown): string[] => checkInputSchema(schema).problems;

  it("rejects a non-object root and a root that is not type object", () => {
    expect(bad(null)).toHaveLength(1);
    expect(bad([])).toHaveLength(1);
    expect(bad("x")).toHaveLength(1);
    expect(bad({ type: "string" }).join()).toMatch(/root must have type "object"/);
    expect(bad({}).join()).toMatch(/root must have type "object"/);
    expect(bad({ type: ["object", "null"] }).join()).toMatch(/root must have type "object"/);
  });

  it("rejects a bad type", () => {
    expect(bad({ type: "object", properties: { a: { type: "str" } } }).join()).toMatch(/properties\.a\.type/);
    expect(bad({ type: "object", properties: { a: { type: [] } } }).join()).toMatch(/empty array/);
    expect(bad({ type: "object", properties: { a: { type: ["string", 3] } } }).join()).toMatch(/properties\.a\.type/);
    expect(bad({ type: "object", properties: { a: { type: 5 } } }).join()).toMatch(/properties\.a\.type/);
  });

  it("rejects a bad enum", () => {
    const p = (e: unknown) => bad({ type: "object", properties: { a: { enum: e } } }).join();
    expect(p([])).toMatch(/non-empty/);
    expect(p("x")).toMatch(/non-empty/);
    expect(p([{}])).toMatch(/string, number, boolean or null/);
    expect(p([[1]])).toMatch(/string, number, boolean or null/);
    expect(p(Array.from({ length: 201 }, (_, i) => i))).toMatch(/max 200/);
    expect(bad({ type: "object", properties: { a: { enum: Array.from({ length: 200 }, (_, i) => i) } } })).toEqual([]);
  });

  it("rejects non-numeric bounds, including a boolean exclusiveMinimum", () => {
    const p = (k: string, v: unknown) => bad({ type: "object", properties: { a: { [k]: v } } }).join();
    expect(p("minimum", "0")).toMatch(/minimum/);
    expect(p("maximum", null)).toMatch(/maximum/);
    expect(p("exclusiveMinimum", true)).toMatch(/a boolean is the old draft-4 form/);
    expect(p("exclusiveMaximum", false)).toMatch(/a boolean is the old draft-4 form/);
    expect(p("minimum", Number.NaN)).toMatch(/finite/);
    expect(p("maximum", Infinity)).toMatch(/finite/);
  });

  it("rejects bad items, properties, required, additionalProperties, description", () => {
    const p = (node: unknown) => bad({ type: "object", properties: { a: node } }).join();
    expect(p({ items: [{ type: "string" }] })).toMatch(/not an array/);
    expect(p({ items: 3 })).toMatch(/items/);
    expect(p({ properties: [] })).toMatch(/properties/);
    expect(p({ properties: { b: "x" } })).toMatch(/properties\.b/);
    expect(p({ required: "a" })).toMatch(/required/);
    expect(p({ required: [1] })).toMatch(/required/);
    expect(p({ required: ["a", "a"] })).toMatch(/unique/);
    expect(p({ additionalProperties: 3 })).toMatch(/additionalProperties/);
    expect(p({ description: 5 })).toMatch(/description/);
    expect(p({ title: {} })).toMatch(/title/);
  });

  it("rejects a __proto__ property key", () => {
    const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"ok":{"type":"string"}}}');
    expect(bad(schema).join()).toMatch(/__proto__/);
  });

  it("rejects nesting deeper than 16 and accepts 16", () => {
    const nest = (levels: number): JsonSchema => {
      const root: JsonSchema = { type: "object" };
      let cur = root;
      for (let i = 0; i < levels; i++) {
        const next: JsonSchema = { type: "object" };
        cur.properties = { n: next };
        cur = next;
      }
      return root;
    };
    expect(bad(nest(16))).toEqual([]);
    expect(bad(nest(17)).join()).toMatch(/deeper than 16/);
    expect(bad(nest(5000)).join()).toMatch(/deeper than 16/);
  });

  it("rejects more than 2000 nodes", () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 2100; i++) props["p" + i] = { type: "string" };
    const r = bad({ type: "object", properties: props });
    expect(r.join()).toMatch(/more than 2000 nodes/);
    const ok: Record<string, unknown> = {};
    for (let i = 0; i < 1900; i++) ok["p" + i] = { type: "string" };
    expect(bad({ type: "object", properties: ok })).toEqual([]);
  });

  it("survives a cyclic schema", () => {
    const s: JsonSchema = { type: "object" };
    s.properties = { self: s };
    expect(bad(s).join()).toMatch(/deeper than 16/);
  });

  it("uses the path prefix", () => {
    expect(checkInputSchema(null, "actions[3].input_schema").problems[0]).toMatch(/^actions\[3\]\.input_schema:/);
  });

  it("caps problems at 50", () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) props["p" + i] = { type: "nope" };
    expect(checkInputSchema({ type: "object", properties: props }).problems).toHaveLength(50);
  });

  it("never throws on getters and exotic values", () => {
    const evil = {
      type: "object",
      get properties(): unknown {
        throw new Error("boom");
      },
    };
    expect(() => checkInputSchema(evil)).not.toThrow();
    expect(checkInputSchema(evil).problems.length).toBeGreaterThan(0);
    expect(() => checkInputSchema(undefined)).not.toThrow();
    expect(() => checkInputSchema(() => 1)).not.toThrow();
  });
});

describe("checkInputSchema: notes", () => {
  it("notes keywords chroma-ae does not check, and never resolves $ref", () => {
    const r = checkInputSchema({
      type: "object",
      properties: {
        a: { type: "string", pattern: "^x", minLength: 1 },
        b: { oneOf: [{ type: "string" }, { type: "number" }] },
        c: { $ref: "#/$defs/thing" },
        d: { madeUpKeyword: 1 },
      },
      $defs: { thing: { type: "string" } },
    });
    expect(r.problems).toEqual([]);
    expect(r.notes).toContain('input_schema.properties.a: "pattern" is not checked by chroma-ae; the product checks it');
    expect(r.notes).toContain('input_schema.properties.a: "minLength" is not checked by chroma-ae; the product checks it');
    expect(r.notes.join("\n")).toMatch(/"oneOf"/);
    expect(r.notes.join("\n")).toMatch(/"\$ref"/);
    expect(r.notes.join("\n")).toMatch(/"\$defs"/);
    expect(r.notes.join("\n")).toMatch(/"madeUpKeyword"/);
  });

  it("caps notes at 20", () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 60; i++) props["p" + i] = { pattern: "x" };
    expect(checkInputSchema({ type: "object", properties: props }).notes).toHaveLength(20);
  });
});

describe("validateArgs: supported keywords", () => {
  it("accepts good scan_folder and import_shot arguments", () => {
    expect(validateArgs(scanSchema, { folder: "D:/x", depth: 3, read_headers: true })).toEqual([]);
    expect(validateArgs(scanSchema, { folder: "D:/x" })).toEqual([]);
    expect(
      validateArgs(importSchema, {
        folder: "D:/x",
        passes: ["beauty", "depth"],
        bin_mode: "flat",
        fps: 23.976,
        start_frame: 0,
        duration_frames: 10,
        bit_depth: 16,
        depth_range: { near: 0, far: 100 },
        online_only: "fail",
        dry_run: true,
      })
    ).toEqual([]);
  });

  it("type: string, number, integer, boolean, object, array, null", () => {
    const s = (type: unknown): JsonSchema => ({ type: "object", properties: { a: { type } } });
    expect(validateArgs(s("string"), { a: 5 })).toEqual(["args.a: must be a string (got 5)"]);
    expect(validateArgs(s("number"), { a: "5" })).toEqual(['args.a: must be a number (got "5")']);
    expect(validateArgs(s("integer"), { a: 1.5 })).toEqual(["args.a: must be an integer (got 1.5)"]);
    expect(validateArgs(s("integer"), { a: 2 })).toEqual([]);
    expect(validateArgs(s("number"), { a: 1.5 })).toEqual([]);
    expect(validateArgs(s("boolean"), { a: 1 })).toEqual(["args.a: must be a boolean (got 1)"]);
    expect(validateArgs(s("object"), { a: [] })).toEqual(["args.a: must be an object (got an array)"]);
    expect(validateArgs(s("object"), { a: null })).toEqual(["args.a: must be an object (got null)"]);
    expect(validateArgs(s("array"), { a: {} })).toEqual(["args.a: must be an array (got an object)"]);
    expect(validateArgs(s("null"), { a: 0 })).toEqual(["args.a: must be null (got 0)"]);
    expect(validateArgs(s("null"), { a: null })).toEqual([]);
    expect(validateArgs(s(["string", "null"]), { a: null })).toEqual([]);
    expect(validateArgs(s(["string", "null"]), { a: 3 })).toEqual(["args.a: must be a string or null (got 3)"]);
  });

  it("rejects NaN and Infinity as numbers, with or without a type", () => {
    const typed: JsonSchema = { type: "object", properties: { a: { type: "number" } } };
    expect(validateArgs(typed, { a: Number.NaN }).join()).toMatch(/args\.a/);
    expect(validateArgs(typed, { a: Infinity }).join()).toMatch(/args\.a/);
    expect(validateArgs(typed, { a: -Infinity }).join()).toMatch(/args\.a/);
    const untyped: JsonSchema = { type: "object", properties: { a: {} } };
    expect(validateArgs(untyped, { a: Number.NaN })).toEqual(["args.a: must be a finite number (got NaN)"]);
    const intSchema: JsonSchema = { type: "object", properties: { a: { type: "integer" } } };
    expect(validateArgs(intSchema, { a: Infinity })).toHaveLength(1);
  });

  it("minimum, maximum, exclusiveMinimum, exclusiveMaximum", () => {
    const s = (kw: Record<string, number>): JsonSchema => ({ type: "object", properties: { a: { type: "number", ...kw } } });
    expect(validateArgs(s({ minimum: 0 }), { a: -1 })).toEqual(["args.a: must be at least 0 (got -1)"]);
    expect(validateArgs(s({ minimum: 0 }), { a: 0 })).toEqual([]);
    expect(validateArgs(s({ maximum: 6 }), { a: 7 })).toEqual(["args.a: must be at most 6 (got 7)"]);
    expect(validateArgs(s({ maximum: 6 }), { a: 6 })).toEqual([]);
    expect(validateArgs(s({ exclusiveMinimum: 0 }), { a: 0 })).toEqual(["args.a: must be greater than 0 (got 0)"]);
    expect(validateArgs(s({ exclusiveMinimum: 0 }), { a: 0.001 })).toEqual([]);
    expect(validateArgs(s({ exclusiveMaximum: 1 }), { a: 1 })).toEqual(["args.a: must be less than 1 (got 1)"]);
    expect(validateArgs(s({ exclusiveMaximum: 1 }), { a: 0.5 })).toEqual([]);
  });

  it("the design message for fps and depth bounds", () => {
    expect(validateArgs(importSchema, { folder: "x", fps: 0 })).toEqual(["args.fps: must be greater than 0 (got 0)"]);
    expect(validateArgs(importSchema, { folder: "x", depth: 7 })).toEqual(["args.depth: must be at most 6 (got 7)"]);
    expect(validateArgs(importSchema, { folder: "x", duration_frames: 0 })).toEqual(["args.duration_frames: must be at least 1 (got 0)"]);
  });

  it("enum with mixed values: 8 differs from \"8\"", () => {
    expect(validateArgs(importSchema, { folder: "x", bit_depth: 8 })).toEqual([]);
    expect(validateArgs(importSchema, { folder: "x", bit_depth: "keep" })).toEqual([]);
    expect(validateArgs(importSchema, { folder: "x", bit_depth: "8" })).toEqual([
      'args.bit_depth: must be one of "recommended", "keep", 8, 16, 32 (got "8")',
    ]);
    expect(validateArgs(importSchema, { folder: "x", bit_depth: 12 })).toEqual([
      'args.bit_depth: must be one of "recommended", "keep", 8, 16, 32 (got 12)',
    ]);
    expect(validateArgs(importSchema, { folder: "x", bin_mode: "other" })[0]).toMatch(/must be one of "shot", "flat"/);
  });

  it("enum of booleans and null", () => {
    const s: JsonSchema = { type: "object", properties: { a: { enum: [true, null] } } };
    expect(validateArgs(s, { a: null })).toEqual([]);
    expect(validateArgs(s, { a: true })).toEqual([]);
    expect(validateArgs(s, { a: false })).toHaveLength(1);
    expect(validateArgs(s, { a: "true" })).toHaveLength(1);
  });

  it("required, using own properties only", () => {
    expect(validateArgs(scanSchema, {})).toEqual(["args.folder: is required"]);
    expect(validateArgs(scanSchema, { depth: 1 })).toEqual(["args.folder: is required"]);
    const s: JsonSchema = { type: "object", required: ["toString", "constructor"] };
    expect(validateArgs(s, {})).toEqual(["args.toString: is required", "args.constructor: is required"]);
  });

  it("additionalProperties false reports each unknown key", () => {
    expect(validateArgs(scanSchema, { folder: "x", a: 1, b: 2 })).toEqual([
      "args.a: is not allowed (additionalProperties is false)",
      "args.b: is not allowed (additionalProperties is false)",
    ]);
    expect(validateArgs({ type: "object" }, { anything: 1 })).toEqual([]);
    expect(validateArgs({ type: "object", additionalProperties: true }, { anything: 1 })).toEqual([]);
  });

  it("additionalProperties as a schema validates unknown keys", () => {
    const s: JsonSchema = {
      type: "object",
      properties: { known: { type: "string" } },
      additionalProperties: { type: "number" },
    };
    expect(validateArgs(s, { known: "a", x: 1, y: 2 })).toEqual([]);
    expect(validateArgs(s, { known: "a", x: "no" })).toEqual(['args.x: must be a number (got "no")']);
    expect(validateArgs(s, { known: 5 })).toEqual(["args.known: must be a string (got 5)"]);
  });

  it("nested objects and arrays with paths", () => {
    expect(validateArgs(importSchema, { folder: "x", passes: ["a", 3, "c", null] })).toEqual([
      "args.passes[1]: must be a string (got 3)",
      "args.passes[3]: must be a string (got null)",
    ]);
    expect(validateArgs(importSchema, { folder: "x", passes: "a" })).toEqual(['args.passes: must be an array (got "a")']);
    expect(validateArgs(importSchema, { folder: "x", depth_range: { near: "0" } })).toEqual([
      "args.depth_range.far: is required",
      'args.depth_range.near: must be a number (got "0")',
    ]);
    expect(validateArgs(importSchema, { folder: "x", depth_range: { near: 0, far: 1, mid: 2 } })).toEqual([
      "args.depth_range.mid: is not allowed (additionalProperties is false)",
    ]);
    const deep: JsonSchema = {
      type: "object",
      properties: { a: { type: "array", items: { type: "object", properties: { b: { type: "array", items: { type: "integer" } } } } } },
    };
    expect(validateArgs(deep, { a: [{ b: [1, 2] }, { b: [3, 4.5] }] })).toEqual(["args.a[1].b[1]: must be an integer (got 4.5)"]);
  });

  it("odd keys get bracket paths", () => {
    const s: JsonSchema = { type: "object", additionalProperties: false };
    expect(validateArgs(s, { "a b": 1 })).toEqual(['args["a b"]: is not allowed (additionalProperties is false)']);
  });

  it("uses a custom root", () => {
    expect(validateArgs(scanSchema, {}, "input")).toEqual(["input.folder: is required"]);
    expect(validateArgs(scanSchema, 5, "input")).toEqual(["input: must be an object (got 5)"]);
  });

  it("root value that is not an object", () => {
    expect(validateArgs(scanSchema, null)).toEqual(["args: must be an object (got null)"]);
    expect(validateArgs(scanSchema, [])).toEqual(["args: must be an object (got an array)"]);
    expect(validateArgs(scanSchema, "x")).toEqual(['args: must be an object (got "x")']);
    expect(validateArgs(scanSchema, undefined)).toEqual(["args: must be an object (got undefined)"]);
  });

  it("never applies defaults and never modifies the input", () => {
    const input = { folder: "x" };
    const copy = JSON.parse(JSON.stringify(input));
    validateArgs(scanSchema, input);
    expect(input).toEqual(copy);
    expect("depth" in input).toBe(false);
    const frozen = Object.freeze({ folder: "x", passes: Object.freeze(["a"]) });
    expect(() => validateArgs(importSchema, frozen)).not.toThrow();
  });

  it("ignores keywords it does not check", () => {
    const s: JsonSchema = { type: "object", properties: { a: { type: "string", pattern: "^x$", minLength: 5, oneOf: [] } } };
    expect(validateArgs(s, { a: "y" })).toEqual([]);
  });

  it("caps problems at 20", () => {
    const items = Array.from({ length: 100 }, () => 1);
    const s: JsonSchema = { type: "object", properties: { a: { type: "array", items: { type: "string" } } } };
    expect(validateArgs(s, { a: items })).toHaveLength(20);
    const extra: Record<string, number> = {};
    for (let i = 0; i < 50; i++) extra["k" + i] = i;
    expect(validateArgs({ type: "object", additionalProperties: false }, extra)).toHaveLength(20);
  });
});

describe("validateArgs: never throws", () => {
  it("garbage schemas validate nothing", () => {
    for (const schema of [null, undefined, 5, "x", [], true] as unknown[]) {
      expect(validateArgs(schema as JsonSchema, { a: 1 })).toEqual([]);
    }
    const weird: JsonSchema = {
      type: 7,
      enum: "x",
      minimum: "a",
      properties: [1],
      required: "folder",
      items: [],
      additionalProperties: 4,
    };
    expect(() => validateArgs(weird, { a: 1 })).not.toThrow();
    expect(() => validateArgs({ type: "object", properties: { a: null, b: 3, c: [] }, required: [1, null] }, { a: 1, b: 2, c: 3 })).not.toThrow();
  });

  it("garbage values", () => {
    for (const v of [null, undefined, [], [[]], 0, "", Symbol("s"), () => 1, 10n, new Date(), new Map()] as unknown[]) {
      expect(() => validateArgs(importSchema, v)).not.toThrow();
    }
  });

  it("deeply nested values", () => {
    let v: unknown = "leaf";
    for (let i = 0; i < 100_000; i++) v = [v];
    const s: JsonSchema = { type: "array", items: {} };
    expect(() => validateArgs(s, v)).not.toThrow();
    let o: Record<string, unknown> = {};
    const top = o;
    for (let i = 0; i < 10_000; i++) {
      const n: Record<string, unknown> = {};
      o.a = n;
      o = n;
    }
    let sch: JsonSchema = { type: "object" };
    const topSchema = sch;
    for (let i = 0; i < 100; i++) {
      const n: JsonSchema = { type: "object" };
      sch.properties = { a: n };
      sch = n;
    }
    const r = validateArgs(topSchema, top);
    expect(r.join()).toMatch(/nested too deeply/);
  });

  it("cyclic values", () => {
    const a: Record<string, unknown> = {};
    a.a = a;
    const s: JsonSchema = { type: "object", properties: { a: { type: "object" } } };
    expect(() => validateArgs(s, a)).not.toThrow();
    const cyc: JsonSchema = { type: "object" };
    cyc.properties = { a: cyc };
    expect(() => validateArgs(cyc, a)).not.toThrow();
  });

  it("throwing getters", () => {
    const v = {
      get folder(): string {
        throw new Error("boom");
      },
    };
    expect(() => validateArgs(scanSchema, v)).not.toThrow();
    expect(validateArgs(scanSchema, v).length).toBeGreaterThan(0);
  });

  it("a __proto__ key in the value is treated as an unknown key", () => {
    const v = JSON.parse('{"folder":"x","__proto__":{"a":1}}');
    expect(validateArgs(scanSchema, v)).toEqual(["args.__proto__: is not allowed (additionalProperties is false)"]);
  });
});

describe("validateArgs: unchecked applicators never cause a refusal", () => {
  it("does not enforce additionalProperties:false next to patternProperties", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: { a: { type: "string" } },
      patternProperties: { "^x_": { type: "number" } },
      additionalProperties: false,
    };
    expect(validateArgs(schema, { a: "ok", x_one: 1 })).toEqual([]);
    expect(validateArgs(schema, { a: 1 })).toHaveLength(1); // the declared property is still checked
  });

  it("does not enforce additionalProperties:false next to allOf (and the other applicators)", () => {
    const withAllOf: JsonSchema = {
      type: "object",
      allOf: [{ properties: { b: { type: "string" } } }],
      properties: { a: { type: "string" } },
      additionalProperties: false,
    };
    expect(validateArgs(withAllOf, { a: "x", b: "y" })).toEqual([]);
    for (const kw of ["anyOf", "oneOf", "not", "$ref", "if", "then", "else", "dependentSchemas", "unevaluatedProperties", "propertyNames"]) {
      const s: JsonSchema = { type: "object", properties: { a: {} }, additionalProperties: false, [kw]: {} };
      expect(validateArgs(s, { zzz: 1 }), kw).toEqual([]);
    }
    // an additionalProperties schema is not enforced either
    expect(validateArgs({ type: "object", allOf: [], additionalProperties: { type: "number" } }, { q: "text" })).toEqual([]);
  });

  it("still enforces additionalProperties:false without an applicator", () => {
    expect(validateArgs({ type: "object", properties: { a: {} }, additionalProperties: false }, { z: 1 })).toHaveLength(1);
  });

  it("does not apply items next to prefixItems (or contains)", () => {
    const schema: JsonSchema = { type: "array", prefixItems: [{ type: "string" }, { type: "number" }], items: { type: "boolean" } };
    expect(validateArgs(schema, ["a", 2, true])).toEqual([]);
    expect(validateArgs(schema, ["a", 2, "tail"])).toEqual([]); // under-check: the product checks the tail
    expect(validateArgs({ type: "array", contains: { type: "string" }, items: { type: "number" } }, ["a", 1])).toEqual([]);
    expect(validateArgs({ type: "array", items: { type: "number" } }, ["a"])).toHaveLength(1);
  });
});
