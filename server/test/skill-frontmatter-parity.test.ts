import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as ts from "../src/guidance/skill-frontmatter.js";
// @ts-expect-error plain ESM without types
import * as mjsModule from "../../scripts/skill-frontmatter.mjs";

type Parsed = { frontmatter: Record<string, unknown>; body: string };
const mjs = mjsModule as {
  parseFrontmatter: (t: string) => Parsed;
  normaliseFrontmatter: (t: string) => { text: string; changed: string[] };
  quoteYamlString: (s: unknown) => string;
  plainScalarProblem: (v: string) => string | null;
  validateSkillFrontmatter: (f: unknown) => string[];
};

const guidanceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "guidance");

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };
function run<T>(fn: () => T): Outcome<T> {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

const doc = (...lines: string[]): string => ["---", ...lines, "---", "body text", ""].join("\n");

const CRAFTED: Array<[string, string]> = [
  ["good minimal", doc("name: my-skill", 'description: "Does a thing."')],
  ["good with metadata", doc("name: my-skill", "description: Plain words only", "metadata:", '  version: "1.0.0"', "  author: someone")],
  ["good single quoted with escape", doc("name: a", "description: 'it''s fine'")],
  ["good escapes", doc("name: a", 'description: "tab\\there \\u00e9 \\/ \\\\ \\" \\b \\f \\n \\r"')],
  ["comments and blank lines", doc("# a comment", "", "name: a", "   ", "description: ok words", "# trailing")],
  ["CRLF", ["---", "name: a", 'description: "d"', "---", "body", ""].join("\r\n")],
  ["no frontmatter", "name: a\ndescription: d\n"],
  ["empty text", ""],
  ["missing closing ---", "---\nname: a\ndescription: d\n"],
  ["body with another ---", doc("name: a", "description: dd") + "more\n---\nend\n"],
  ["tab in a line", doc("name: a", "description:\t\"d\"")],
  ["bad indentation (one space)", doc("name: a", "description: d d", "metadata:", " version: x")],
  ["bad indentation (four spaces)", doc("name: a", "description: d d", "metadata:", "    version: x")],
  ["indented without parent", doc("name: a", "  sub: value")],
  ["nested without a colon", doc("name: a", "metadata:", "  not a key value")],
  ["empty value", doc("name: a", "description:")],
  ["empty nested map", doc("name: a", "description: dd", "metadata:", "other: x")],
  ["empty nested map at the end", doc("name: a", "description: dd", "metadata:")],
  ["plain with ' #'", doc("name: a", "description: has a # comment")],
  ["plain with ': '", doc("name: a", "description: has: colon")],
  ["plain ending with colon", doc("name: a", "description: ends:")],
  ["plain yes", doc("name: a", "description: yes")],
  ["plain null and tilde", doc("name: a", "description: ~")],
  ["plain number", doc("name: a", "description: 123")],
  ["plain float with underscores", doc("name: a", "description: 1_000.5e3")],
  ["plain hex", doc("name: a", "description: 0x1F")],
  ["plain sexagesimal", doc("name: a", "description: 1:30:15")],
  ["plain .inf", doc("name: a", "description: .inf")],
  ["plain date", doc("name: a", "description: 2026-11-28")],
  ["plain date with time", doc("name: a", "description: 2026-11-28T10:00:00Z")],
  ["plain starting with an indicator", doc("name: a", "description: [list]")],
  ["plain starting with dash-space", doc("name: a", "description: - item")],
  ["plain starting with quote char", doc("name: a", "description: @handle")],
  ["plain equals and merge key", doc("name: a", "description: <<")],
  ["number key", doc("1: x", "name: a")],
  ["boolean key", doc("yes: x", "name: a")],
  ["date key", doc("2026-11-28: x")],
  ["bad key characters", doc("na me: x")],
  ["key with leading hyphen", doc("-name: x")],
  ["duplicate key", doc("name: a", "name: b")],
  ["duplicate nested key", doc("name: a", "metadata:", "  k: 1x", "  k: 2x")],
  ["__proto__ top level", doc("__proto__: x", "name: a")],
  ["__proto__ nested", doc("name: a", "metadata:", "  __proto__: x")],
  ["constructor key", doc("name: a", "constructor: value", "description: dd")],
  ["unterminated double quote", doc("name: a", 'description: "never ends')],
  ["unterminated single quote", doc("name: a", "description: 'never ends")],
  ["text after closing double quote", doc("name: a", 'description: "x" y')],
  ["text after closing single quote", doc("name: a", "description: 'x' y")],
  ["bad escape \\x", doc("name: a", 'description: "bad \\x41"')],
  ["bad escape \\u short", doc("name: a", 'description: "bad \\u12"')],
  ["trailing backslash", doc("name: a", 'description: "trail\\')],
  ["control char in double quoted via \\u0001", doc("name: a", 'description: "x\\u0001y"')],
  ["NEL char via \\u0085", doc("name: a", 'description: "x\\u0085y"')],
  ["line separator raw", doc("name: a", "description: \"x y\"")],
  ["BOM raw in plain", doc("name: a", "description: ﻿abc")],
  ["tab escape in single quote", doc("name: a", "description: 'x\ty'")],
  ["leading space after colon many", doc("name:    a", 'description:   "ok"')],
  ["long name", doc("name: " + "a".repeat(70), 'description: "d"')],
  ["long description", doc("name: a", 'description: "' + "d".repeat(1100) + '"')],
  ["uppercase name", doc("name: MySkill", 'description: "d"')],
  ["double hyphen name", doc("name: a--b", 'description: "d"')],
  ["trailing hyphen name", doc("name: a-", 'description: "d"')],
  ["compatibility too long", doc("name: a", 'description: "d"', 'compatibility: "' + "c".repeat(501) + '"')],
  ["compatibility ok", doc("name: a", 'description: "d"', "compatibility: Works with AE")],
  ["compatibility as map", doc("name: a", 'description: "d"', "compatibility:", "  x: y1")],
  ["metadata as string", doc("name: a", 'description: "d"', "metadata: just text")],
  ["only name", doc("name: a")],
  ["only description", doc('description: "d"')],
  ["unicode content", doc("name: a", 'description: "café — naïve \u{1F600}"')],
  ["whitespace-only description", doc("name: a", "description: '   '")],
  ["key with colon-less line", doc("name: a", "justtext")],
  ["value containing url", doc("name: a", "description: see https://example.com/x")],
  ["trailing spaces on a line", doc("name: a   ", "description: dd  ")],
];

describe("skill-frontmatter TS port: parity with scripts/skill-frontmatter.mjs", () => {
  it("has at least 25 crafted inputs", () => {
    expect(CRAFTED.length).toBeGreaterThanOrEqual(25);
  });

  for (const [label, text] of CRAFTED) {
    it(`parseFrontmatter and validateSkillFrontmatter agree: ${label}`, () => {
      const a = run(() => mjs.parseFrontmatter(text));
      const b = run(() => ts.parseFrontmatter(text));
      expect(b).toEqual(a);
      if (a.ok && b.ok) {
        expect(Object.getPrototypeOf(b.value.frontmatter)).toBe(Object.prototype);
        expect(ts.validateSkillFrontmatter(b.value.frontmatter)).toEqual(mjs.validateSkillFrontmatter(a.value.frontmatter));
      }
    });

    it(`normaliseFrontmatter agrees: ${label}`, () => {
      expect(run(() => ts.normaliseFrontmatter(text))).toEqual(run(() => mjs.normaliseFrontmatter(text)));
    });
  }

  it("covers both outcomes (some inputs parse, some throw)", () => {
    const outcomes = CRAFTED.map(([, t]) => run(() => mjs.parseFrontmatter(t)).ok);
    expect(outcomes.filter(Boolean).length).toBeGreaterThanOrEqual(8);
    expect(outcomes.filter((o) => !o).length).toBeGreaterThanOrEqual(25);
  });

  it("agrees on every server/guidance/*/SKILL.md", () => {
    const dirs = fs
      .readdirSync(guidanceRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(guidanceRoot, e.name, "SKILL.md")))
      .map((e) => e.name);
    expect(dirs.length).toBeGreaterThanOrEqual(5);
    for (const d of dirs) {
      const text = fs.readFileSync(path.join(guidanceRoot, d, "SKILL.md"), "utf8");
      const a = run(() => mjs.parseFrontmatter(text));
      const b = run(() => ts.parseFrontmatter(text));
      expect(a.ok, `${d} parses`).toBe(true);
      expect(b).toEqual(a);
      if (a.ok) expect(ts.validateSkillFrontmatter(a.value.frontmatter)).toEqual([]);
      expect(run(() => ts.normaliseFrontmatter(text))).toEqual(run(() => mjs.normaliseFrontmatter(text)));
    }
  });

  it("validateSkillFrontmatter agrees on non-parsed shapes", () => {
    const shapes: unknown[] = [
      null,
      undefined,
      0,
      "x",
      [],
      {},
      { name: 5, description: 5 },
      { name: "", description: "d" },
      { name: "ok", description: "  " },
      { name: "ok", description: "d", compatibility: 5 },
      { name: "ok", description: "d", compatibility: "c".repeat(501) },
      { name: "ok", description: "d", metadata: null },
      { name: "ok", description: "d", metadata: [] },
      { name: "ok", description: "d", metadata: "s" },
      { name: "ok", description: "d", metadata: { a: 1 } },
      { name: "ok", description: "d", metadata: { a: "1", b: "2" } },
      { name: "-bad", description: "d" },
      { name: "a".repeat(65), description: "d" },
      { name: "ok", description: "d".repeat(1025) },
    ];
    for (const s of shapes) {
      expect(ts.validateSkillFrontmatter(s)).toEqual(mjs.validateSkillFrontmatter(s));
    }
  });

  it("plainScalarProblem and quoteYamlString agree", () => {
    const samples = ["", "a", " a", "a ", "a: b", "a #b", "a:", "[a", "- a", "-", "?", "= ", "=", "<<", "TRUE", "No", "~", "12", "1e5", "0b11", ".5", "1:2", "-.INF", "2026-1-2", "a\u0000b", "a\u007fb", "a b", "plain words"];
    for (const s of samples) {
      expect(ts.plainScalarProblem(s)).toBe(mjs.plainScalarProblem(s));
      expect(ts.quoteYamlString(s)).toBe(mjs.quoteYamlString(s));
    }
    expect(ts.quoteYamlString(5)).toBe(mjs.quoteYamlString(5));
    expect(ts.quoteYamlString("x\u007fy z\u0085")).toBe(mjs.quoteYamlString("x\u007fy z\u0085"));
  });

  it("a port that has no Node APIs: the source imports nothing", () => {
    const src = fs.readFileSync(path.resolve(guidanceRoot, "..", "src", "guidance", "skill-frontmatter.ts"), "utf8");
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/\brequire\(|process\.|Buffer\b/);
  });
});
