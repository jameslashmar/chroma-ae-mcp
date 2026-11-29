/**
 * Product discovery (src/products/discovery.ts) and the per-bridge runtime (runtime.ts), against the
 * fake-product fixture and temp copies of it that the tests modify.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCP_SKILLS } from "../src/guidance/content.generated.js";
import { discoverProducts, discoveryFingerprint, PRODUCT_MAX_BYTES, PRODUCT_MAX_SKILLS, SKILL_FILE_MAX_BYTES } from "../src/products/discovery.js";
import { installProductRuntime, productRuntime, ProductRuntime } from "../src/products/runtime.js";
import type { CepBridge, ToolContext } from "../src/tools/common.js";
import { FakeCepBus } from "./support/fake-cep-bus.js";

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-product");
const PANEL = "com.chroma.test.fakegulp.panel";
const BACKGROUND = "com.chroma.test.fakegulp.background";
const SKILL = "fake-gulp-import-shot";

const dirs: string[] = [];
const buses: FakeCepBus[] = [];
const runtimes: ProductRuntime[] = [];
afterEach(() => {
  for (const b of buses.splice(0)) b.dispose();
  for (const r of runtimes.splice(0)) r.dispose();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-products-"));
  dirs.push(d);
  return d;
}
const real = (p: string): string => fs.realpathSync.native(p);

/** A temp copy of the fixture at <tmp>/<name>; returns its path. */
function copyFixture(name = "fake-product", parent: string = tmp()): string {
  const dest = path.join(parent, name);
  fs.cpSync(FIXTURE, dest, { recursive: true });
  return dest;
}

function exts(base: string, how: "basePath" | "mainPath" = "basePath") {
  const mk = (id: string) =>
    how === "basePath"
      ? { id, name: id, basePath: base }
      : { id, name: id, mainPath: path.join(base, "client", "index.html") };
  return [mk(PANEL), mk(BACKGROUND)];
}

function busFor(...bases: string[]): FakeCepBus {
  const b = new FakeCepBus({ extensions: bases.flatMap((x) => exts(x)) });
  buses.push(b);
  return b;
}

const manifestOf = (base: string): Record<string, any> => JSON.parse(fs.readFileSync(path.join(base, "mcp", "actions.json"), "utf8"));
const writeManifest = (base: string, m: unknown): void => fs.writeFileSync(path.join(base, "mcp", "actions.json"), JSON.stringify(m, null, 2));
const skillMd = (base: string, dir = SKILL): string => path.join(base, "mcp", "skills", dir, "SKILL.md");
const sha = (s: string): string => crypto.createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");

function addSkill(base: string, dir: string, name: string, body = "Body.\n"): void {
  const d = path.join(base, "mcp", "skills", dir);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "SKILL.md"), `---\nname: ${name}\ndescription: "A test skill."\n---\n\n# ${name}\n\n${body}`);
}

describe("the fixture", () => {
  it("is discovered: product, version, extension ids grouped under one base, actions resolved", async () => {
    const bus = busFor(FIXTURE);
    const d = await discoverProducts(bus);
    expect(d.rejected).toEqual([]);
    expect(d.skill_problems).toEqual([]);
    expect(d.notes).toEqual([]);
    expect(d.products).toHaveLength(1);
    const p = d.products[0];
    expect(p).toMatchObject({
      product: "fake_gulp",
      name: "Fake Gulp",
      version: "2.2.0",
      panel_extension_id: PANEL,
      extension_ids: [BACKGROUND, PANEL].sort(),
      base_path: real(FIXTURE),
      shadowed: [],
    });
    expect(p.manifest_path).toBe(path.join(real(FIXTURE), "mcp", "actions.json"));
    expect(p.actions.map((a) => a.name)).toEqual(["scan_folder", "import_shot"]);
    const scan = p.actions[0];
    expect(scan).toMatchObject({ title: "Scan a render folder", writes: false, timeout_ms: 120000 });
    const imp = p.actions[1];
    expect(imp).toMatchObject({ title: "Import a shot", writes: true, timeout_ms: 300000 });
    expect(imp.input_schema).toMatchObject({ type: "object", additionalProperties: false, required: ["folder"] });
    expect(d.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isNaN(Date.parse(d.scanned_at))).toBe(false);
  });

  it("serves its skill with sha256 digests of the served text and sizes in UTF-8 bytes", async () => {
    const d = await discoverProducts(busFor(FIXTURE));
    const s = d.products[0].skills[0];
    expect(s).toMatchObject({ name: SKILL, product: "fake_gulp", dir: SKILL, uri: `skill://${SKILL}/SKILL.md` });
    expect(s.frontmatter.name).toBe(SKILL);
    expect(s.frontmatter.description).toContain("Fake Gulp");
    expect(s.files.map((f) => f.path)).toEqual(["SKILL.md", "references/aovs.md"]);
    for (const f of s.files) {
      expect(f.sha256).toBe(crypto.createHash("sha256").update(f.text, "utf8").digest("hex"));
      expect(f.size).toBe(Buffer.byteLength(f.text, "utf8"));
      expect(f.mimeType).toBe("text/markdown");
      expect(f.text).not.toContain("\r");
      // the fixture is stored with LF endings, so the served text is the file
      expect(f.text).toBe(fs.readFileSync(path.join(FIXTURE, "mcp", "skills", SKILL, f.path), "utf8"));
    }
  });
});

describe("finding the bundle folder", () => {
  it("accepts basePath as a file:/// URL with %20", async () => {
    const base = copyFixture("my product");
    const url = pathToFileURL(base).href;
    expect(url).toContain("%20");
    const bus = new FakeCepBus({ extensions: [PANEL, BACKGROUND].map((id) => ({ id, name: id, basePath: url })) });
    buses.push(bus);
    const d = await discoverProducts(bus);
    expect(d.products.map((p) => p.product)).toEqual(["fake_gulp"]);
    expect(d.products[0].base_path).toBe(real(base));
    expect(d.products[0].extension_ids).toHaveLength(2);
  });

  it("walks up from mainPath when there is no basePath", async () => {
    const base = copyFixture();
    fs.mkdirSync(path.join(base, "client", "a", "b"), { recursive: true });
    fs.writeFileSync(path.join(base, "client", "a", "b", "deep.html"), "x");
    const bus = new FakeCepBus({
      extensions: [
        { id: PANEL, name: "p", mainPath: path.join(base, "client", "index.html") },
        { id: BACKGROUND, name: "b", mainPath: path.join(base, "client", "a", "b", "deep.html") },
      ],
    });
    buses.push(bus);
    const d = await discoverProducts(bus);
    expect(d.products).toHaveLength(1);
    expect(d.products[0].extension_ids).toHaveLength(2);
  });

  it("skips an extension with neither, and says so", async () => {
    const bus = busFor(FIXTURE);
    bus.extensions.push({ id: "com.example.lonely", name: "Lonely" });
    const d = await discoverProducts(bus);
    expect(d.products).toHaveLength(1);
    expect(d.products[0].extension_ids).not.toContain("com.example.lonely");
    expect(d.notes.join("\n")).toContain("1 extension(s) have no usable base folder");
  });

  it("is not a product when there is no mcp/actions.json (silently)", async () => {
    const base = copyFixture();
    fs.rmSync(path.join(base, "mcp"), { recursive: true });
    const d = await discoverProducts(busFor(base));
    expect(d.products).toEqual([]);
    expect(d.rejected).toEqual([]);
    expect(d.notes).toEqual([]);
  });
});

describe("bad manifests", () => {
  async function rejectedFor(mutate: (base: string) => void) {
    const base = copyFixture();
    mutate(base);
    const d = await discoverProducts(busFor(base));
    expect(d.products).toEqual([]);
    expect(d.rejected).toHaveLength(1);
    return d.rejected[0];
  }

  it("rejects bad JSON, with a reason", async () => {
    const r = await rejectedFor((b) => fs.writeFileSync(path.join(b, "mcp", "actions.json"), "{ nope"));
    expect(r.problems.join(" ")).toMatch(/not valid JSON/);
    expect(r.extension_ids).toHaveLength(2);
  });

  it("rejects schema 2 and keeps the product and version it could read", async () => {
    const r = await rejectedFor((b) => writeManifest(b, { ...manifestOf(b), schema: 2 }));
    expect(r.problems.join(" ")).toContain("schema 2");
    expect(r).toMatchObject({ product: "fake_gulp", version: "2.2.0" });
  });

  it("rejects a manifest over 1 MiB", async () => {
    const r = await rejectedFor((b) => writeManifest(b, { ...manifestOf(b), padding: "x".repeat(1_048_577) }));
    expect(r.problems.join(" ")).toMatch(/larger than 1048576 bytes/);
  });

  it("rejects a panel_extension_id that is not in this bundle", async () => {
    const r = await rejectedFor((b) => writeManifest(b, { ...manifestOf(b), panel_extension_id: "com.other.panel" }));
    expect(r.problems).toEqual(["panel_extension_id com.other.panel is not an extension of this bundle"]);
  });

  it("rejects an actions.json that resolves outside the bundle (junction or symlink)", async () => {
    const base = copyFixture();
    const outside = path.join(tmp(), "outside");
    fs.mkdirSync(path.join(outside), { recursive: true });
    fs.copyFileSync(path.join(base, "mcp", "actions.json"), path.join(outside, "actions.json"));
    fs.rmSync(path.join(base, "mcp"), { recursive: true });
    try {
      fs.symlinkSync(outside, path.join(base, "mcp"), "junction");
    } catch {
      // Cannot create a link here (no privilege): the escape check is not exercised on this machine.
      return;
    }
    const d = await discoverProducts(busFor(base));
    expect(d.products).toEqual([]);
    expect(d.rejected[0].problems.join(" ")).toContain("outside the bundle folder");
  });

  it("a bad bundle does not hide a good one elsewhere", async () => {
    const bad = copyFixture("bad");
    fs.writeFileSync(path.join(bad, "mcp", "actions.json"), "{");
    const bus = new FakeCepBus({
      extensions: [
        { id: "com.bad.panel", name: "bad", basePath: bad },
        ...exts(FIXTURE),
      ],
    });
    buses.push(bus);
    const d = await discoverProducts(bus);
    expect(d.products.map((p) => p.product)).toEqual(["fake_gulp"]);
    expect(d.rejected).toHaveLength(1);
    expect(d.rejected[0].base_path).toBe(real(bad));
  });
});

describe("two bundles claim one product", () => {
  function twoVersions(vA: string, vB: string) {
    const parent = tmp();
    const a = copyFixture("a-bundle", parent);
    const b = copyFixture("b-bundle", parent);
    writeManifest(a, { ...manifestOf(a), version: vA });
    writeManifest(b, { ...manifestOf(b), version: vB });
    return { a, b };
  }

  it("the newer version wins; shadowed and a note say so", async () => {
    const { a, b } = twoVersions("2.1.0", "2.2.0"); // the older one sorts first by path
    const d = await discoverProducts(busFor(a, b));
    expect(d.products).toHaveLength(1);
    expect(d.products[0]).toMatchObject({ version: "2.2.0", base_path: real(b) });
    expect(d.products[0].shadowed).toEqual([{ version: "2.1.0", base_path: real(a), extension_ids: [BACKGROUND, PANEL].sort() }]);
    expect(d.notes).toEqual([`Two extensions claim product "fake_gulp": using 2.2.0 at ${real(b)}; ignoring 2.1.0 at ${real(a)}.`]);
  });

  it("compares versions numerically (2.10.0 beats 2.9.1)", async () => {
    const { a, b } = twoVersions("2.10.0", "2.9.1");
    const d = await discoverProducts(busFor(a, b));
    expect(d.products[0].version).toBe("2.10.0");
  });

  it("equal versions: the first by base path wins", async () => {
    const { a, b } = twoVersions("2.2.0", "2.2.0");
    const d = await discoverProducts(busFor(b, a)); // listed in the other order
    expect(d.products[0].base_path).toBe(real(a));
    expect(d.products[0].shadowed.map((s) => s.base_path)).toEqual([real(b)]);
    expect(d.notes).toHaveLength(1);
  });
});

describe("skills", () => {
  it("rejects a SKILL.md with bad frontmatter and keeps the good skill", async () => {
    const base = copyFixture();
    addSkill(base, "bad-one", "fake-gulp-bad");
    fs.writeFileSync(skillMd(base, "bad-one"), "---\nname: fake-gulp-bad\n\tdescription: x\n---\nBody\n");
    const d = await discoverProducts(busFor(base));
    expect(d.products[0].skills.map((s) => s.name)).toEqual([SKILL]);
    expect(d.skill_problems).toHaveLength(1);
    expect(d.skill_problems[0]).toMatchObject({ product: "fake_gulp", skill_dir: "bad-one" });
    expect(d.skill_problems[0].problems[0]).toContain("tabs are not allowed");
  });

  it("rejects a name that is invalid per the Agent Skills rules", async () => {
    const base = copyFixture();
    addSkill(base, "caps", "Fake-Gulp-Caps");
    const d = await discoverProducts(busFor(base));
    expect(d.products[0].skills.map((s) => s.name)).toEqual([SKILL]);
    expect(d.skill_problems[0].problems.join(" ")).toContain("lowercase letters");
  });

  it("rejects a name that does not fit the product (gulp-x for fake_gulp)", async () => {
    const base = copyFixture();
    addSkill(base, "wrong", "gulp-x");
    const d = await discoverProducts(busFor(base));
    expect(d.products[0].skills.map((s) => s.name)).toEqual([SKILL]);
    expect(d.skill_problems).toEqual([
      {
        product: "fake_gulp",
        skill_dir: "wrong",
        name: "gulp-x",
        problems: [`skill name "gulp-x" must be the product's skill prefix or start with it plus "-" (product "fake_gulp")`],
      },
    ]);
  });

  it("accepts the bare skill prefix as a name (fake-gulp)", async () => {
    const base = copyFixture();
    addSkill(base, "root", "fake-gulp");
    const d = await discoverProducts(busFor(base));
    expect(d.products[0].skills.map((s) => s.name).sort()).toEqual(["fake-gulp", SKILL]);
  });

  it("rejects a whole product whose skill prefix would cover a built-in skill name (captions, ae, chroma)", async () => {
    expect(MCP_SKILLS.map((x) => x.name)).toContain("captions");
    expect(MCP_SKILLS.map((x) => x.name)).toContain("ae-fonts");
    for (const product of ["captions", "ae", "chroma"]) {
      const base = copyFixture();
      writeManifest(base, { ...manifestOf(base), product });
      const d = await discoverProducts(busFor(base));
      expect(d.products, product).toEqual([]);
      expect(d.rejected).toHaveLength(1);
      expect(d.rejected[0]).toMatchObject({ product, base_path: real(base) });
      expect(d.rejected[0].problems[0]).toMatch(/its skills could pass for chroma-ae's own \(/);
    }
    const base = copyFixture();
    writeManifest(base, { ...manifestOf(base), product: "ae" });
    const d = await discoverProducts(busFor(base));
    const first = MCP_SKILLS.map((x) => x.name).find((n) => n === "ae" || n.startsWith("ae-"));
    expect(first).toBeDefined();
    expect(d.rejected[0].problems[0]).toContain(`(${first})`);
  });

  it("a built-in name that does not start with the prefix does not reject the product (fake_gulp)", async () => {
    const d = await discoverProducts(busFor(copyFixture()), { builtinSkillNames: ["fake-gulping", "other"] });
    expect(d.rejected).toEqual([]);
    expect(d.products).toHaveLength(1);
  });

  it("a skill name that fits a longer installed product's prefix belongs to that product", async () => {
    const parent = tmp();
    const one = copyFixture("one", parent);
    const two = copyFixture("two", parent);
    writeManifest(one, { ...manifestOf(one), product: "fake", panel_extension_id: "com.one.panel" });
    writeManifest(two, { ...manifestOf(two), product: "fake_gulp" });
    addSkill(one, "x", "fake-gulp-clash"); // fits "fake" too, but belongs to fake_gulp
    addSkill(one, "y", "fake-other");
    addSkill(two, "x", "fake-gulp-clash");
    const bus = new FakeCepBus({
      extensions: [
        { id: "com.one.panel", name: "one", basePath: one },
        ...exts(two),
      ],
    });
    buses.push(bus);
    const d = await discoverProducts(bus);
    expect(d.products.map((p) => p.product)).toEqual(["fake", "fake_gulp"]);
    expect(d.products[0].skills.map((s) => s.name)).toEqual(["fake-other"]);
    expect(d.products[1].skills.map((s) => s.name)).toContain("fake-gulp-clash");
    const p = d.skill_problems.find((x) => x.product === "fake" && x.name === "fake-gulp-clash");
    expect(p?.problems[0]).toMatch(/belongs to product fake_gulp/);
  });

  it("ignores non-.md files and skips a file name with a space, with a note", async () => {
    const base = copyFixture();
    const refs = path.join(base, "mcp", "skills", SKILL, "references");
    fs.writeFileSync(path.join(refs, "data.json"), "{}");
    fs.writeFileSync(path.join(refs, "notes.txt"), "x");
    fs.writeFileSync(path.join(refs, "my notes.md"), "# Notes\n");
    const d = await discoverProducts(busFor(base));
    const s = d.products[0].skills[0];
    expect(s.files.map((f) => f.path)).toEqual(["SKILL.md", "references/aovs.md"]);
    expect(d.skill_problems).toHaveLength(1);
    expect(d.skill_problems[0]).toMatchObject({ name: SKILL, skill_dir: SKILL });
    expect(d.skill_problems[0].problems).toEqual(["references/my notes.md skipped: file names use letters, digits, dot, underscore and hyphen only"]);
  });

  it("sorts files by path with SKILL.md first", async () => {
    const base = copyFixture();
    const refs = path.join(base, "mcp", "skills", SKILL, "references");
    fs.writeFileSync(path.join(refs, "b.md"), "# B\n");
    fs.writeFileSync(path.join(refs, "A.md"), "# A\n");
    fs.writeFileSync(path.join(base, "mcp", "skills", SKILL, "extra.md"), "# E\n");
    const d = await discoverProducts(busFor(base));
    expect(d.products[0].skills[0].files.map((f) => f.path)).toEqual(["SKILL.md", "extra.md", "references/A.md", "references/aovs.md", "references/b.md"]);
  });

  it("normalises a BOM and CRLF: the digest is that of the LF text", async () => {
    const base = copyFixture();
    const lf = fs.readFileSync(skillMd(base), "utf8");
    fs.writeFileSync(skillMd(base), "﻿" + lf.replace(/\n/g, "\r\n"));
    fs.writeFileSync(path.join(base, "mcp", "skills", SKILL, "references", "aovs.md"), "﻿# Passes — café\r\nLine\r\n");
    const d = await discoverProducts(busFor(base));
    const s = d.products[0].skills[0];
    expect(s.files[0].text).toBe(lf);
    expect(s.files[0].sha256).toBe(sha(lf));
    expect(s.files[0].size).toBe(Buffer.byteLength(lf, "utf8"));
    const ref = s.files[1];
    expect(ref.text).toBe("# Passes — café\nLine\n");
    expect(ref.sha256).toBe(sha(ref.text));
    expect(ref.size).toBe(Buffer.byteLength(ref.text, "utf8")); // bytes, not characters
    expect(ref.size).toBeGreaterThan(ref.text.length);
  });

  it("skips a file over 2 MiB but keeps the skill; a file at the limit is kept", async () => {
    const base = copyFixture();
    const refs = path.join(base, "mcp", "skills", SKILL, "references");
    fs.writeFileSync(path.join(refs, "big.md"), "# Big\n" + "x".repeat(SKILL_FILE_MAX_BYTES));
    fs.writeFileSync(path.join(refs, "edge.md"), "# Edge\n" + "x".repeat(SKILL_FILE_MAX_BYTES - 7));
    const d = await discoverProducts(busFor(base));
    const files = d.products[0].skills[0].files;
    expect(files.map((f) => f.path)).toEqual(["SKILL.md", "references/aovs.md", "references/edge.md"]);
    expect(files[2].size).toBe(SKILL_FILE_MAX_BYTES);
    expect(d.skill_problems[0].problems[0]).toContain("references/big.md skipped");
  });

  it("rejects a skill whose SKILL.md is over 2 MiB", async () => {
    const base = copyFixture();
    fs.appendFileSync(skillMd(base), "x".repeat(SKILL_FILE_MAX_BYTES));
    const d = await discoverProducts(busFor(base));
    expect(d.products[0].skills).toEqual([]);
    expect(d.skill_problems[0].problems[0]).toContain("SKILL.md rejected");
  });

  it("caps the number of product skills (maxSkills); the rest are rejected", async () => {
    const base = copyFixture();
    addSkill(base, "a", "fake-gulp-a");
    addSkill(base, "b", "fake-gulp-b");
    const d = await discoverProducts(busFor(base), { maxSkills: 2 });
    expect(d.products[0].skills.map((s) => s.dir)).toEqual(["a", "b"]); // sorted by directory name
    expect(d.skill_problems).toEqual([
      { product: "fake_gulp", skill_dir: SKILL, problems: ["not read: over the 100 skills a server may offer"] },
    ]);
  });

  it("the default cap is 100 minus the built-ins", async () => {
    const base = copyFixture();
    const room = 100 - MCP_SKILLS.length;
    for (let i = 0; i < room + 2; i++) addSkill(base, `s${String(i).padStart(3, "0")}`, `fake-gulp-s${i}`);
    const d = await discoverProducts(busFor(base), { limits: { productMaxSkills: 1000 } });
    expect(d.products[0].skills).toHaveLength(room);
    expect(d.skill_problems).toHaveLength(3); // room + 3 candidates (import-shot sorts first), room accepted
  });

  it("looks at no more than 100 skill folders per product, and reads no SKILL.md past the cap", async () => {
    const base = copyFixture();
    for (let i = 0; i < 101; i++) addSkill(base, `s${String(i).padStart(3, "0")}`, `fake-gulp-s${i}`);
    const capped = await discoverProducts(busFor(base), { maxSkills: 500, limits: { productMaxSkills: 1000 } });
    expect(capped.products[0].skills).toHaveLength(100);
    expect(capped.skill_problems[0].problems[0]).toMatch(/holds more than 100 entries; only 100 of them were looked at/);
    const few = await discoverProducts(busFor(base), { maxSkills: 1 });
    expect(few.products[0].skills).toHaveLength(1);
    expect(few.skill_problems.filter((p) => p.problems[0].startsWith("not read:"))).toHaveLength(99);
  });

  it("skips a folder of references that escapes the skill folder (junction)", async () => {
    const base = copyFixture();
    const outside = path.join(tmp(), "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.md"), "# Secret\n");
    try {
      fs.symlinkSync(outside, path.join(base, "mcp", "skills", SKILL, "leak"), "junction");
    } catch {
      return; // no privilege to create a link here; the escape check is not exercised
    }
    const d = await discoverProducts(busFor(base));
    expect(d.products[0].skills[0].files.map((f) => f.path)).toEqual(["SKILL.md", "references/aovs.md"]);
    expect(d.skill_problems[0].problems.join(" ")).toContain("leak");
  });

  it("limits folder depth to 8", async () => {
    const base = copyFixture();
    const deep = path.join(base, "mcp", "skills", SKILL, "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8");
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, "ok.md"), "# Ok\n");
    fs.mkdirSync(path.join(deep, "d9"));
    fs.writeFileSync(path.join(deep, "d9", "no.md"), "# No\n");
    const d = await discoverProducts(busFor(base));
    const paths = d.products[0].skills[0].files.map((f) => f.path);
    expect(paths).toContain("d1/d2/d3/d4/d5/d6/d7/d8/ok.md");
    expect(paths.some((p) => p.endsWith("no.md"))).toBe(false);
  });
});

describe("caching", () => {
  function counted(bus: FakeCepBus): { calls: () => number } {
    let n = 0;
    const orig = bus.listExtensions.bind(bus);
    bus.listExtensions = () => {
      n++;
      return orig();
    };
    return { calls: () => n };
  }

  it("discover() twice does one scan", async () => {
    const bus = busFor(FIXTURE);
    const c = counted(bus);
    const rt = new ProductRuntime(bus);
    const a = await rt.discover();
    const b = await rt.discover();
    expect(b).toBe(a);
    expect(c.calls()).toBe(1);
  });

  it("within recheckMs nothing is even stat-ed; after it, an unchanged fingerprint keeps the cache", async () => {
    const bus = busFor(FIXTURE);
    const c = counted(bus);
    let now = 1000;
    const rt = new ProductRuntime(bus, { recheckMs: 500, now: () => now });
    const a = await rt.discover();
    now += 100;
    expect(await rt.discover()).toBe(a);
    expect(c.calls()).toBe(1);
    now += 1000;
    expect(await rt.discover()).toBe(a); // fingerprint recomputed (one list call), same
    expect(c.calls()).toBe(2);
  });

  it("picks up a changed actions.json after recheckMs, but not before", async () => {
    const base = copyFixture();
    const bus = busFor(base);
    let now = 1000;
    const rt = new ProductRuntime(bus, { recheckMs: 500, now: () => now });
    const a = await rt.discover();
    expect(a.products[0].version).toBe("2.2.0");
    writeManifest(base, { ...manifestOf(base), version: "2.3.10" });
    now += 100;
    expect((await rt.discover()).products[0].version).toBe("2.2.0"); // throttled
    now += 1000;
    const b = await rt.discover();
    expect(b).not.toBe(a);
    expect(b.products[0].version).toBe("2.3.10");
  });

  it("picks up an edited SKILL.md", async () => {
    const base = copyFixture();
    const rt = new ProductRuntime(busFor(base), { recheckMs: 0 });
    const a = await rt.discover();
    fs.appendFileSync(skillMd(base), "\nMore text.\n");
    const b = await rt.discover();
    expect(b).not.toBe(a);
    expect(b.products[0].skills[0].files[0].text).toContain("More text.");
  });

  it("picks up a newly installed product (the extension list changes)", async () => {
    const bus = busFor();
    const rt = new ProductRuntime(bus, { recheckMs: 0 });
    expect((await rt.discover()).products).toEqual([]);
    bus.extensions.push(...exts(FIXTURE));
    expect((await rt.discover()).products.map((p) => p.product)).toEqual(["fake_gulp"]);
  });

  it("force always rescans", async () => {
    const bus = busFor(FIXTURE);
    const c = counted(bus);
    const rt = new ProductRuntime(bus);
    const a = await rt.discover();
    const b = await rt.discover({ force: true });
    expect(b).not.toBe(a);
    expect(c.calls()).toBe(2);
  });

  it("concurrent calls share one scan", async () => {
    const bus = busFor(FIXTURE);
    const c = counted(bus);
    const rt = new ProductRuntime(bus);
    const [a, b, d] = await Promise.all([rt.discover(), rt.discover(), rt.discover({ force: false })]);
    expect(b).toBe(a);
    expect(d).toBe(a);
    expect(c.calls()).toBe(1);
  });

  it("a forced call during a running scan gets that scan", async () => {
    const bus = busFor(FIXTURE);
    const c = counted(bus);
    const rt = new ProductRuntime(bus);
    const [a, b] = await Promise.all([rt.discover({ force: true }), rt.discover({ force: true })]);
    expect(b).toBe(a);
    expect(c.calls()).toBe(1);
  });

  it("invalidate() rescans on the next call", async () => {
    const bus = busFor(FIXTURE);
    const c = counted(bus);
    const rt = new ProductRuntime(bus);
    const a = await rt.discover();
    rt.invalidate();
    const b = await rt.discover();
    expect(b).not.toBe(a);
    expect(c.calls()).toBe(2);
    expect(await rt.discover()).toBe(b);
  });

  it("noteProductVersion invalidates only for a different version of a known product", async () => {
    const rt = new ProductRuntime(busFor(FIXTURE));
    expect(rt.noteProductVersion("fake_gulp", "9.9.9")).toBe(false); // nothing cached yet
    const a = await rt.discover();
    expect(rt.noteProductVersion("fake_gulp", "2.2.0")).toBe(false);
    expect(rt.noteProductVersion("fake_gulp", null)).toBe(false);
    expect(rt.noteProductVersion("other", "1.0.0")).toBe(false);
    expect(rt.noteProductVersion("fake_gulp", "2.3.0")).toBe(true);
    expect(await rt.discover()).not.toBe(a);
  });

  it("a throwing listExtensions gives an empty discovery with a note, never a rejection", async () => {
    const bus = busFor(FIXTURE);
    bus.listExtensions = () => {
      throw new Error("host gone");
    };
    const d = await discoverProducts(bus);
    expect(d.products).toEqual([]);
    expect(d.notes).toEqual(["Could not list the installed extensions: host gone"]);
    const rt = new ProductRuntime(bus, { recheckMs: 0 });
    expect((await rt.discover()).products).toEqual([]);
    // and recovery: once the list works again the next discover finds the product
    bus.listExtensions = FakeCepBus.prototype.listExtensions.bind(bus);
    expect((await rt.discover()).products).toHaveLength(1);
  });

  it("a rejecting listExtensions promise is handled the same way", async () => {
    const bus = busFor(FIXTURE);
    (bus as unknown as { listExtensions: () => Promise<never> }).listExtensions = () => Promise.reject(new Error("async fail"));
    const d = await discoverProducts(bus);
    expect(d.products).toEqual([]);
    expect(d.notes[0]).toContain("async fail");
    expect(typeof (await discoveryFingerprint(bus))).toBe("string");
  });

  it("listExtensions may return a promise", async () => {
    const bus = busFor(FIXTURE);
    const orig = bus.listExtensions.bind(bus);
    (bus as unknown as { listExtensions: () => Promise<unknown> }).listExtensions = async () => orig();
    expect((await discoverProducts(bus)).products).toHaveLength(1);
  });
});

describe("productRuntime(ctx)", () => {
  const ctxOf = (cep?: CepBridge, log?: ToolContext["log"]): ToolContext => ({ cep, log } as unknown as ToolContext);

  it("is null without ctx.cep", () => {
    expect(productRuntime(ctxOf())).toBeNull();
  });

  it("is one runtime per cep object", () => {
    const a = busFor(FIXTURE);
    const b = busFor(FIXTURE);
    const r1 = productRuntime(ctxOf(a))!;
    runtimes.push(r1);
    expect(productRuntime(ctxOf(a))).toBe(r1);
    const r2 = productRuntime(ctxOf(b))!;
    runtimes.push(r2);
    expect(r2).not.toBe(r1);
  });

  it("installProductRuntime replaces the runtime and applies its options", async () => {
    const bus = busFor(FIXTURE);
    const first = productRuntime(ctxOf(bus))!;
    const second = installProductRuntime(bus, { recheckMs: 0, maxSkills: 0 });
    runtimes.push(first, second);
    expect(second).not.toBe(first);
    expect(productRuntime(ctxOf(bus))).toBe(second);
    const d = await second.discover();
    expect(d.products[0].skills).toEqual([]); // maxSkills 0
    expect(d.skill_problems).toHaveLength(1);
  });

  it("builds its transport from the bridge, once", () => {
    const bus = busFor(FIXTURE);
    const rt = productRuntime(ctxOf(bus))!;
    runtimes.push(rt);
    expect(rt.transport).not.toBeNull();
    expect(rt.transport).toBe(rt.transport);
  });

  it("has no transport when the bridge cannot dispatch or listen", () => {
    const bridge: CepBridge = { listExtensions: () => [], openExtension: () => true };
    const rt = productRuntime(ctxOf(bridge))!;
    expect(rt.transport).toBeNull();
    const half: CepBridge = { ...bridge, dispatchEvent: () => true };
    expect(installProductRuntime(half).transport).toBeNull();
  });

  it("logs through ctx.log by default", async () => {
    const bad = copyFixture();
    fs.writeFileSync(path.join(bad, "mcp", "actions.json"), "{");
    const lines: string[] = [];
    const rt = productRuntime(ctxOf(busFor(bad), (l, m) => void lines.push(`${l} ${m}`)))!;
    await rt.discover();
    expect(lines.join("\n")).toContain("Product manifest rejected");
  });

  it("starts with no active call", () => {
    expect(new ProductRuntime(busFor()).active).toBeNull();
  });
});

describe("skill reads stay bounded", () => {
  /** Files read below `needle` while `run` runs, by the real readFile. */
  async function readsOf(needle: string, run: () => Promise<void>): Promise<string[]> {
    const read: string[] = [];
    const orig = fs.promises.readFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, "readFile").mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (typeof p === "string" && p.includes(needle)) read.push(p);
      return (orig as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
    }) as typeof fs.promises.readFile);
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return read;
  }

  function manyRefs(base: string, count: number, size: number): void {
    const refs = path.join(base, "mcp", "skills", SKILL, "bulk");
    fs.mkdirSync(refs, { recursive: true });
    for (let i = 0; i < count; i++) fs.writeFileSync(path.join(refs, `f${String(i).padStart(2, "0")}.md`), "# F\n" + "x".repeat(size));
  }

  it("stops reading once the per-skill byte budget is used up (20 files, room for 3)", async () => {
    const base = copyFixture();
    manyRefs(base, 20, 100_000);
    let d!: Awaited<ReturnType<typeof discoverProducts>>;
    const read = await readsOf(`${path.sep}bulk${path.sep}`, async () => {
      d = await discoverProducts(busFor(base), { limits: { skillMaxBytes: 350_000 } });
    });
    // SKILL.md and aovs.md are small; three 100 kB files fit, the fourth is refused by its stat size before any read
    expect(read.length).toBeLessThanOrEqual(3);
    const files = d.products[0].skills[0].files.filter((f) => f.path.startsWith("bulk/"));
    expect(files.length).toBe(read.length);
    const problems = d.skill_problems[0].problems;
    expect(problems.some((p) => /^bulk\/f\d+\.md skipped: over 350000 bytes in one skill$/.test(p))).toBe(true);
    expect(problems.filter((p) => p.startsWith("the rest of the skill was skipped"))).toHaveLength(1);
    expect(problems.filter((p) => p.startsWith("bulk/"))).toHaveLength(1); // one refusal, not one per file
  });

  it("counts attempted files, not only accepted ones, against the file cap (no reads for refused files)", async () => {
    const base = copyFixture();
    manyRefs(base, 30, 10_000);
    let d!: Awaited<ReturnType<typeof discoverProducts>>;
    const read = await readsOf(`${path.sep}bulk${path.sep}`, async () => {
      // every bulk file is over the per-file limit, so none is accepted; the cap must still end the loop
      d = await discoverProducts(busFor(base), { limits: { fileMaxBytes: 5000, maxFiles: 5 } });
    });
    expect(read).toEqual([]);
    const problems = d.skill_problems.flatMap((p) => p.problems);
    expect(problems.filter((p) => /over 5 files in one skill; the rest was skipped/.test(p))).toHaveLength(1);
    expect(problems.filter((p) => p.startsWith("bulk/")).length).toBeLessThanOrEqual(5);
  });

  it("walks a link back to an ancestor once and says so (loop -> .)", async () => {
    const base = copyFixture();
    const skillDir = path.join(base, "mcp", "skills", SKILL);
    try {
      fs.symlinkSync(skillDir, path.join(skillDir, "loop"), "junction");
    } catch {
      return; // no privilege to create a link here; the loop check is not exercised
    }
    const d = await discoverProducts(busFor(base));
    expect(d.products[0].skills[0].files.map((f) => f.path)).toEqual(["SKILL.md", "references/aovs.md"]);
    expect(d.skill_problems[0].problems.join(" ")).toMatch(/loop\/ skipped: it is a folder that is already listed/);
  });

  // Node before 22 (CEP's 17.7.2, and Node 20 in CI) reports a Windows junction as a plain folder, not a link.
  // Replay that on any Node: opendir hands back every link to a folder as a folder.
  function asOldNode(): { mockRestore(): void } {
    const realOpendir = fs.promises.opendir.bind(fs.promises);
    return vi.spyOn(fs.promises, "opendir").mockImplementation((async (dir: fs.PathLike, opts?: fs.OpenDirOptions) => {
      const handle = await realOpendir(dir, opts);
      return {
        close: () => handle.close(),
        async *[Symbol.asyncIterator]() {
          for await (const ent of handle) {
            const linkToFolder = ent.isSymbolicLink() && fs.statSync(path.join(String(dir), ent.name), { throwIfNoEntry: false })?.isDirectory();
            if (!linkToFolder) yield ent;
            else yield { name: ent.name, isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
          }
        },
      };
    }) as unknown as typeof fs.promises.opendir);
  }

  it("on old Node, still walks a junction back to an ancestor once (it looks like a plain folder there)", async () => {
    const base = copyFixture();
    const skillDir = path.join(base, "mcp", "skills", SKILL);
    try {
      fs.symlinkSync(skillDir, path.join(skillDir, "loop"), "junction");
    } catch {
      return; // no privilege to create a link here
    }
    const spy = asOldNode();
    try {
      const d = await discoverProducts(busFor(base));
      expect(d.products[0].skills[0].files.map((f) => f.path)).toEqual(["SKILL.md", "references/aovs.md"]);
      expect(d.skill_problems[0].problems.join(" ")).toMatch(/loop\/ skipped: it is a folder that is already listed/);
    } finally {
      spy.mockRestore();
    }
  });

  it("on old Node, does not walk a junction that leads outside the skill folder", async () => {
    const base = copyFixture();
    const skillDir = path.join(base, "mcp", "skills", SKILL);
    const outside = path.join(base, "elsewhere");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "secret.md"), "# not part of the skill\n");
    try {
      fs.symlinkSync(outside, path.join(skillDir, "out"), "junction");
    } catch {
      return; // no privilege to create a link here
    }
    const spy = asOldNode();
    try {
      const d = await discoverProducts(busFor(base));
      expect(d.products[0].skills[0].files.map((f) => f.path)).toEqual(["SKILL.md", "references/aovs.md"]);
      expect(d.skill_problems[0].problems.join(" ")).toMatch(/out skipped: it points outside the skill folder/);
    } finally {
      spy.mockRestore();
    }
  });

  it("never calls readdir: folders are read with opendir and a cap", async () => {
    const base = copyFixture();
    const spy = vi.spyOn(fs.promises, "readdir");
    try {
      await discoverProducts(busFor(base));
      await discoveryFingerprint(busFor(base));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("serves a lower-case skill.md at most once, and a skill folder named ..x is not 'outside'", async () => {
    const base = copyFixture();
    const lower = path.join(base, "mcp", "skills", SKILL, "skill.md");
    if (!fs.existsSync(lower)) fs.writeFileSync(lower, "# lower\n"); // on a case-insensitive file system it is SKILL.md itself
    addSkill(base, "..x", "fake-gulp-dots");
    const d = await discoverProducts(busFor(base));
    const sk = d.products[0].skills.find((s) => s.name === SKILL);
    expect(sk?.files.filter((f) => f.path.toLowerCase() === "skill.md")).toHaveLength(1);
    expect(d.products[0].skills.map((s) => s.name)).toContain("fake-gulp-dots");
    expect(d.skill_problems.flatMap((p) => p.problems).join(" ")).not.toContain("outside");
  });
});

describe("text in problems is bounded", () => {
  it("does not copy a 100 KB frontmatter name into the problem, and cuts the problem text", async () => {
    const base = copyFixture();
    const big = "Bad" + "Q".repeat(100_000);
    addSkill(base, "huge", big);
    const d = await discoverProducts(busFor(base));
    const p = d.skill_problems.find((x) => x.skill_dir === "huge");
    expect(p).toBeDefined();
    expect(p?.name).toBeUndefined();
    expect(JSON.stringify(p).length).toBeLessThan(1000);
    expect(JSON.stringify(d.skill_problems).length).toBeLessThan(2000);
  });

  it("cuts a long file name quoted in a problem to 120 characters and replaces control characters", async () => {
    const base = copyFixture();
    const refs = path.join(base, "mcp", "skills", SKILL, "references");
    fs.writeFileSync(path.join(refs, "my notes " + "y".repeat(200) + ".md"), "# Long\n");
    const d = await discoverProducts(busFor(base));
    const line = d.skill_problems[0].problems.find((x) => x.includes("my notes"));
    expect(line).toBeDefined();
    expect(line!.length).toBeLessThan(120 + 100);
    expect(line).toContain("...");
  });
});

describe("per-product skill budgets", () => {
  it("exports the caps", () => {
    expect(PRODUCT_MAX_SKILLS).toBe(25);
    expect(PRODUCT_MAX_BYTES).toBe(8 * 1024 * 1024);
  });

  it("one product cannot take every slot: 25 skills by default, the rest 'not read'", async () => {
    const base = copyFixture();
    for (let i = 0; i < 40; i++) addSkill(base, `s${String(i).padStart(2, "0")}`, `fake-gulp-s${i}`);
    const d = await discoverProducts(busFor(base));
    expect(d.products[0].skills).toHaveLength(PRODUCT_MAX_SKILLS);
    const refused = d.skill_problems.filter((p) => p.problems[0] === `not read: over the ${PRODUCT_MAX_SKILLS} skills one product may offer`);
    expect(refused).toHaveLength(41 - PRODUCT_MAX_SKILLS); // 40 added + the fixture's own skill
  });

  it("the next product still gets its slots after a product that used its share", async () => {
    const parent = tmp();
    const one = copyFixture("one", parent);
    const two = copyFixture("two", parent);
    for (let i = 0; i < 6; i++) addSkill(one, `s${i}`, `fake-gulp-s${i}`);
    writeManifest(two, { ...manifestOf(two), product: "other", panel_extension_id: "com.other.panel" });
    fs.rmSync(path.join(two, "mcp", "skills", SKILL), { recursive: true });
    addSkill(two, "a", "other-a");
    const bus = new FakeCepBus({
      extensions: [
        { id: "com.other.panel", name: "two", basePath: two },
        ...exts(one),
      ],
    });
    buses.push(bus);
    const d = await discoverProducts(bus, { maxSkills: 5, limits: { productMaxSkills: 3 } });
    const byProduct = Object.fromEntries(d.products.map((p) => [p.product, p.skills.map((s) => s.name)]));
    expect(byProduct.fake_gulp).toHaveLength(3);
    expect(byProduct.other).toEqual(["other-a"]);
  });

  it("caps the bytes of skill text per product", async () => {
    const base = copyFixture();
    fs.rmSync(path.join(base, "mcp", "skills", SKILL), { recursive: true });
    for (const n of ["a", "b", "c"]) addSkill(base, n, `fake-gulp-${n}`, "z".repeat(300));
    const one = fs.statSync(skillMd(base, "a")).size;
    const d = await discoverProducts(busFor(base), { limits: { productMaxBytes: one * 2 + 10 } });
    expect(d.products[0].skills.map((s) => s.dir)).toEqual(["a", "b"]);
    expect(d.skill_problems).toHaveLength(1);
    expect(d.skill_problems[0].skill_dir).toBe("c");
    expect(d.skill_problems[0].problems[0]).toMatch(/SKILL\.md rejected: over \d+ bytes across one product's skills/);
  });
});
