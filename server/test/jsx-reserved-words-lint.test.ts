import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import * as vm from "node:vm";
import { afterAll, describe, expect, it } from "vitest";
import { FakeProject, loadHost } from "./support/fake-ae.js";

const repoRoot = path.resolve(__dirname, "..", "..");
const lintScript = path.join(repoRoot, "scripts", "lint-jsx.mjs");
const require = createRequire(import.meta.url);

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function lint(source: string): { status: number | null; out: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ae-lint-"));
  tmpDirs.push(dir);
  const file = path.join(dir, "case.jsx");
  fs.writeFileSync(file, source, "utf8");
  const r = spawnSync(process.execPath, [lintScript, file], { encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("lint-jsx: ES3 reserved words", () => {
  const bad: Array<[string, string, string]> = [
    ["var short = 1;", "short", "variable name"],
    ["var a = 1, final = 2;", "final", "variable name"],
    ["function char(x) { return x; }", "char", "function name"],
    ["function f(int, y) { return y; }", "int", "parameter name"],
    ["var f = function (a, default) { return a; };", "default", "parameter name"],
    ["try { f(); } catch (class) { }", "class", "catch variable name"],
    ["var counts = { move: 0, delete: 0 };", "delete", "object-literal key"],
    ["var o = {\n  final: 1\n};", "final", "object-literal key"],
    ["var o = { boolean: true };", "boolean", "object-literal key"],
    ["var n = obj.final;", "final", "after a dot"],
    ["var n = obj.item.default;", "default", "after a dot"],
    ["obj.delete(1);", "delete", "after a dot"],
  ];
  for (const [code, word, kind] of bad) {
    it(`fails on ${kind}: ${code.split("\n")[0]}`, () => {
      const r = lint(code);
      expect(r.status).toBe(1);
      expect(r.out).toContain(`reserved word '${word}'`);
      expect(r.out).toContain(kind);
    });
  }

  const good: string[] = [
    'var counts = { move: 0, "delete": 0 }; counts["delete"] += 1;',
    'var d = obj["default"]; var s = obj["short"];',
    "var shortSide = 1; var finalValue = 2;",
    "switch (x) {\n  case 1: break;\n  default: y = 2;\n}",
    "var o = { a: c ? 1 : null, b: true, d: false };",
    "var t = x ? true : false; delete o.k; for (var i = 0; i < 3; i++) { }",
    "// var short = 1; obj.delete()\nvar s = 'var short; { delete: 1 }';",
    "var x = typeof y; var z = new Foo(); if (a instanceof B) { }",
  ];
  for (const code of good) {
    it(`passes: ${code.split("\n")[0]}`, () => {
      const r = lint(code);
      expect(r.out).toContain("JSX Lint Passed");
      expect(r.status).toBe(0);
    });
  }

  it("catches the two defects that broke captions.jsx and projectitems.jsx in After Effects", () => {
    const a = lint("    var s = args.style || {};\n    var short = Math.min(comp.width, comp.height);\n");
    expect(a.status).toBe(1);
    expect(a.out).toContain("case.jsx:2: ES3 reserved word 'short'");
    const b = lint("  function planSummary(P, args) {\n    var counts = { create_folder: 0, move: 0, rename: 0, label: 0, comment: 0, delete: 0 };\n  }\n");
    expect(b.status).toBe(1);
    expect(b.out).toContain("case.jsx:2: ES3 reserved word 'delete'");
  });

  it("leaves the shipped host files clean", () => {
    const r = spawnSync(process.execPath, [lintScript], { encoding: "utf8", cwd: repoRoot });
    expect(r.stdout + r.stderr).toContain("0 issues");
    expect(r.status).toBe(0);
  });
});

const common = require(path.join(repoRoot, "panel", "client", "common.js")) as {
  buildBootScript: (core: string, extDir: string, files: string[], coreStamp?: string | null) => string;
  coreJsxStamp: (coreJsxPath: string, fsImpl?: { statSync: (p: string) => unknown }) => string | null;
  parseBootResult: (raw: string) => null | { aeVersion: string; failures: Array<{ file: string; line: number | null; message: string }> };
};

type HostObject = Record<string, unknown> & { __version?: string; __coreStamp?: string };

// Runs the boot script under node:vm with a stand-in $.evalFile. The stand-in core.jsx keeps
// the real file's guard (a loaded copy with __version makes it return at once) and builds a
// new object each time it runs; each ext file that loads marks the object it attached to.
function runBoot(
  files: string[],
  failing: Record<string, { line?: number; message: string }>,
  coreLoads = true,
  opts: { stamp?: string | null; existing?: HostObject | null; coreThrows?: boolean } = {}
) {
  const loaded: string[] = [];
  let coreEvals = 0;
  const sandbox: Record<string, unknown> = { app: { version: "26.0x68" } };
  if (opts.existing !== undefined) sandbox.__chromaAe = opts.existing;
  sandbox.$ = {
    global: sandbox,
    evalFile(p: string) {
      const base = path.basename(p);
      if (base === "core.jsx") {
        coreEvals++;
        if (opts.coreThrows) throw new Error("core.jsx: Syntax error");
        const cur = sandbox.__chromaAe as HostObject | null | undefined;
        if (cur && cur.__version) return;
        if (coreLoads) sandbox.__chromaAe = { __version: "0.1.0", generation: coreEvals };
        return;
      }
      if (failing[base]) {
        const e = new Error(failing[base].message) as Error & { line?: number };
        e.line = failing[base].line;
        throw e;
      }
      loaded.push(base);
      const host = sandbox.__chromaAe as HostObject | null | undefined;
      if (host) host[base] = true;
    },
  };
  const script = common.buildBootScript("C:/ext/host/core.jsx", "C:/ext/host/ext", files, opts.stamp);
  // The script is ES3 text. node:vm shows only that it is valid JS, but it exercises the control flow.
  let raw = "";
  let error: Error | null = null;
  try {
    raw = vm.runInNewContext(script, sandbox) as string;
  } catch (e) {
    error = e as Error;
  }
  return { raw, error, loaded, coreEvals, host: sandbox.__chromaAe as HostObject | null | undefined };
}

describe("service boot script: one bad ext file does not stop the others", () => {
  it("is plain ES3 text (no let/const/arrows/template strings, no JSON, no chained ternary)", () => {
    for (const stamp of [undefined, null, "2091:1764500000000"]) {
      const script = common.buildBootScript("C:/ext/host/core.jsx", "C:/ext/host/ext", ["a.jsx", "b.jsx"], stamp);
      expect(script).not.toMatch(/\b(let|const|class)\b|=>|`|JSON\./);
      // The repo's own ExtendScript lint (chained ternaries, ES3 reserved words, ASCII).
      const r = lint(script + "\n");
      expect(r.out).toContain("JSX Lint Passed");
      expect(r.status).toBe(0);
    }
  });

  it("loads every ext file when none fail and returns the plain ok result", () => {
    const { raw, loaded } = runBoot(["a.jsx", "b.jsx", "c.jsx"], {});
    expect(raw).toBe("26.0x68|ok");
    expect(loaded).toEqual(["a.jsx", "b.jsx", "c.jsx"]);
    expect(common.parseBootResult(raw)).toEqual({ aeVersion: "26.0x68", failures: [] });
  });

  it("keeps loading the files after a bad one and reports file, line and message", () => {
    const { raw, loaded } = runBoot(
      ["a.jsx", "captions.jsx", "projectitems.jsx", "z.jsx"],
      {
        "captions.jsx": { line: 885, message: "Illegal use of reserved word" },
        "projectitems.jsx": { line: 1365, message: "Illegal use of\nreserved word" },
      }
    );
    expect(loaded).toEqual(["a.jsx", "z.jsx"]);
    const parsed = common.parseBootResult(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.aeVersion).toBe("26.0x68");
    expect(parsed!.failures).toEqual([
      { file: "captions.jsx", line: 885, message: "Illegal use of reserved word" },
      { file: "projectitems.jsx", line: 1365, message: "Illegal use of reserved word" },
    ]);
  });

  it("still resolves with a failure that has no line number", () => {
    const { raw } = runBoot(["a.jsx"], { "a.jsx": { message: "boom" } });
    expect(common.parseBootResult(raw)!.failures).toEqual([{ file: "a.jsx", line: null, message: "boom" }]);
  });

  it("reports 'missing' (not ok) when core did not load", () => {
    const { raw } = runBoot(["a.jsx"], {}, false);
    expect(raw).toBe("missing");
    expect(common.parseBootResult(raw)).toBeNull();
    expect(common.parseBootResult("EvalScript error.")).toBeNull();
  });
});

// ExtendScript keeps __chromaAe across a reload of the service page, so without a stamp a
// changed core.jsx stayed unloaded until AE restarted while the ext files were new.
describe("service boot script: core.jsx is loaded again when it changed on disk", () => {
  function loadedCore(stamp?: string): HostObject {
    const o: HostObject = { __version: "0.1.0", generation: 0 };
    if (stamp !== undefined) o.__coreStamp = stamp;
    return o;
  }

  it("loads core.jsx on the first boot and records the stamp", () => {
    const { raw, coreEvals, host } = runBoot(["a.jsx"], {}, true, { stamp: "2091:1000" });
    expect(raw).toBe("26.0x68|ok");
    expect(coreEvals).toBe(1);
    expect(host!.__coreStamp).toBe("2091:1000");
    expect(host!["a.jsx"]).toBe(true);
  });

  it("does not evaluate core.jsx again when the stamp is unchanged", () => {
    const existing = loadedCore("2091:1000");
    const { raw, coreEvals, loaded, host } = runBoot(["a.jsx", "b.jsx"], {}, true, { stamp: "2091:1000", existing });
    expect(raw).toBe("26.0x68|ok");
    expect(coreEvals).toBe(0);
    expect(host).toBe(existing);
    expect(loaded).toEqual(["a.jsx", "b.jsx"]);
    expect(existing["a.jsx"]).toBe(true);
  });

  it("evaluates core.jsx again into a new object when the stamp differs, and the ext files attach to it", () => {
    const existing = loadedCore("2091:1000");
    const { raw, coreEvals, host } = runBoot(["a.jsx", "b.jsx"], {}, true, { stamp: "2100:2000", existing });
    expect(raw).toBe("26.0x68|ok");
    expect(coreEvals).toBe(1);
    expect(host).not.toBe(existing);
    expect(host!.generation).toBe(1);
    expect(host!.__coreStamp).toBe("2100:2000");
    expect(host!["a.jsx"]).toBe(true);
    expect(host!["b.jsx"]).toBe(true);
    expect(existing["a.jsx"]).toBeUndefined();
  });

  it("replaces a copy loaded by a boot that carried no stamp (an older panel)", () => {
    const existing = loadedCore();
    const { raw, coreEvals, host } = runBoot(["a.jsx"], {}, true, { stamp: "2100:2000", existing });
    expect(raw).toBe("26.0x68|ok");
    expect(coreEvals).toBe(1);
    expect(host).not.toBe(existing);
    expect(host!.__coreStamp).toBe("2100:2000");
  });

  it("without a stamp (unreadable) loads core.jsx only when it is missing, as before", () => {
    for (const stamp of [null, undefined]) {
      const existing = loadedCore("2091:1000");
      const kept = runBoot(["a.jsx"], {}, true, { stamp, existing });
      expect(kept.raw).toBe("26.0x68|ok");
      expect(kept.coreEvals).toBe(0);
      expect(kept.host).toBe(existing);
      expect(existing.__coreStamp).toBe("2091:1000");
      expect(existing["a.jsx"]).toBe(true);

      const fresh = runBoot(["a.jsx"], {}, true, { stamp });
      expect(fresh.raw).toBe("26.0x68|ok");
      expect(fresh.coreEvals).toBe(1);
      expect(fresh.host!.__coreStamp).toBeUndefined();
    }
  });

  it("puts the loaded copy back when the changed core.jsx throws, and the boot fails as before", () => {
    const existing = loadedCore("2091:1000");
    const { raw, error, loaded, host } = runBoot(["a.jsx"], {}, true, { stamp: "2100:2000", existing, coreThrows: true });
    expect(error?.message).toMatch(/Syntax error/);
    expect(raw).toBe("");
    expect(host).toBe(existing);
    expect(existing.__coreStamp).toBe("2091:1000"); // the next boot tries the file again
    expect(loaded).toEqual([]);
  });

  it("with the real core.jsx: the boot replaces a loaded copy whose guard would skip the new file", () => {
    const hostDir = path.join(repoRoot, "panel", "host");
    const corePath = path.join(hostDir, "core.jsx");
    const marker = 'A.__version = "0.1.0";';
    const source = fs.readFileSync(corePath, "utf8");
    expect(source).toContain(marker);
    const edited = source.replace(marker, `${marker} A.__edited = true;`);

    // A copy loaded by an earlier boot (no stamp), with an ext file attached.
    const { G } = loadHost(new FakeProject(), ["track.jsx"]);
    const old = G.__chromaAe;
    expect(typeof old.createTrackNull).toBe("function");
    let coreEvals = 0;
    G.$.evalFile = (p: string) => {
      const base = path.basename(p);
      let src: string;
      if (base === "core.jsx") {
        coreEvals++;
        src = edited;
      } else {
        src = fs.readFileSync(path.join(hostDir, "ext", base), "utf8");
      }
      vm.runInContext(src, G, { filename: base });
    };

    // core.jsx's own guard keeps the loaded copy: evaluating the file alone changes nothing.
    G.$.evalFile(corePath);
    expect(G.__chromaAe).toBe(old);
    expect(old.__edited).toBeUndefined();
    coreEvals = 0;

    const boot = (stamp: string | null) =>
      vm.runInContext(common.buildBootScript(corePath, path.join(hostDir, "ext"), ["track.jsx"], stamp), G) as string;
    expect(boot("100:1")).toBe("26.2.1|ok");
    const fresh = G.__chromaAe;
    expect(fresh).not.toBe(old);
    expect(fresh.__edited).toBe(true);
    expect(fresh.__coreStamp).toBe("100:1");
    expect(typeof fresh.createTrackNull).toBe("function");
    expect(coreEvals).toBe(1);

    expect(boot("100:1")).toBe("26.2.1|ok");
    expect(G.__chromaAe).toBe(fresh);
    expect(coreEvals).toBe(1);
  });
});

describe("coreJsxStamp", () => {
  it("is '<size>:<mtime ms>', from mtimeMs or mtime", () => {
    expect(common.coreJsxStamp("core.jsx", { statSync: () => ({ size: 1234, mtimeMs: 1764500000123.75 }) })).toBe("1234:1764500000123");
    expect(common.coreJsxStamp("core.jsx", { statSync: () => ({ size: 5, mtime: new Date(1764500000000) }) })).toBe("5:1764500000000");
  });

  it("is null when the file cannot be stat'ed or the stat is incomplete", () => {
    const enoent = () => {
      throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    };
    expect(common.coreJsxStamp("core.jsx", { statSync: enoent })).toBeNull();
    expect(common.coreJsxStamp("core.jsx", { statSync: () => ({ size: 5 }) })).toBeNull();
    expect(common.coreJsxStamp(path.join(os.tmpdir(), "chroma-ae-no-such-dir", "core.jsx"))).toBeNull();
  });

  it("reads the real file, and a changed file gets another stamp", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ae-stamp-"));
    tmpDirs.push(dir);
    const file = path.join(dir, "core.jsx");
    fs.writeFileSync(file, "var a = 1;\n", "utf8");
    const st = fs.statSync(file);
    const first = common.coreJsxStamp(file);
    expect(first).toBe(`${st.size}:${Math.floor(st.mtimeMs)}`);
    fs.writeFileSync(file, "var a = 12;\n", "utf8");
    expect(common.coreJsxStamp(file)).not.toBe(first);
  });
});
