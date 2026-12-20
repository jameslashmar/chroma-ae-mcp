import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// chroma_key.py's logic that needs neither torch nor a GPU (profile choice, output names, hint maths, the lines
// upstream prints, error mapping) is run by its own `contract` command, with a clean CPython 3.12 (CHROMA_TEST_PYTHON;
// the tests are skipped without it). The helper's own runtime (torch, CorridorKey) is not needed: it imports them only
// inside the commands that use them, which is what these tests also prove.
const python = process.env.CHROMA_TEST_PYTHON && spawnSync(process.env.CHROMA_TEST_PYTHON, ["-I", "-c", "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)"]).status === 0 ? process.env.CHROMA_TEST_PYTHON : null;
const script = path.resolve(__dirname, "..", "..", "panel", "tools", "corridorkey", "chroma_key.py");

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const run = (args: string[]) => spawnSync(python!, ["-I", "-u", script, ...args], { encoding: "utf8", timeout: 60_000 });
const lastLine = (s: string) => JSON.parse(s.trim().split("\n").pop()!) as Record<string, unknown>;

describe("chroma_key.py without torch", () => {
  it.skipIf(!python)("prints its help on a bare Python", () => {
    const r = run(["--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("probe");
    expect(r.stdout).toContain("selftest");
    expect(r.stdout).toContain("key");
    expect(r.stderr).toBe("");
    const k = run(["key", "--help"]);
    expect(k.status).toBe(0);
    for (const flag of ["--ck", "--input", "--output", "--format", "--linear", "--outputs", "--despill", "--hint-first", "--hint-dir", "--hint-quality", "--fps", "--temp", "--reserve-gb", "--overshoot", "--low-vram", "--review", "--stats", "--name"]) {
      expect(k.stdout).toContain(flag);
    }
  });

  it.skipIf(!python)("compiles", () => {
    // in memory: py_compile would leave a __pycache__ folder in panel/tools/corridorkey
    const r = spawnSync(python!, ["-I", "-c", "import sys; compile(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1], 'exec')", script], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it.skipIf(!python)("passes its contract checks (profile choice, names, hint maths, upstream's lines, error mapping)", () => {
    const r = run(["contract"]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const a = lastLine(r.stdout);
    expect(a.ok).toBe(true);
    // includes the auto reserve (a 6 GB card keeps 5 GB for torch, above the 2.7 GB of weights) and, where numpy and cv2 exist, the empty-hint refusals
    expect(a.checks).toBeGreaterThan(50);
    // stdout is the answer and nothing else
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
  });

  it.skipIf(!python)("answers a bad command line with a JSON line and exit 1, not usage text on stdout", () => {
    const r = run(["key", "--ck", "x"]);
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toMatchObject({ ok: false, error: "bad_input" });
    expect(String(lastLine(r.stdout).message)).toContain("--input");
  });

  it.skipIf(!python)("takes --reserve-gb as auto (the default) or a number of GB, nothing else", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ckpy-"));
    tmpDirs.push(dir);
    const base = ["key", "--ck", dir, "--input", path.join(dir, "nope"), "--output", path.join(dir, "out"), "--format", "png16", "--temp", path.join(dir, "tmp")];
    // accepted: the run goes on to the missing frames folder
    for (const v of ["auto", "AUTO", "2.5", "0"]) expect(lastLine(run([...base, "--reserve-gb", v]).stdout)).toMatchObject({ ok: false, error: "bad_input", message: expect.stringContaining("frames folder") });
    expect(lastLine(run([...base, "--reserve-gb", "-1"]).stdout)).toMatchObject({ ok: false, error: "bad_input", message: expect.stringContaining("--reserve-gb") });
    expect(lastLine(run([...base, "--reserve-gb", "lots"]).stdout)).toMatchObject({ ok: false, error: "bad_input" });
    expect(run(["selftest", "--help"]).stdout).toContain("--reserve-gb");
  });

  it.skipIf(!python)("refuses a missing frames folder before it imports anything heavy", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ckpy-"));
    tmpDirs.push(dir);
    const r = run(["key", "--ck", dir, "--input", path.join(dir, "nope"), "--output", path.join(dir, "out"), "--format", "png16", "--temp", path.join(dir, "tmp")]);
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toMatchObject({ ok: false, error: "bad_input" });
    // nothing was made
    expect(fs.existsSync(path.join(dir, "out"))).toBe(false);
    const bad = run(["key", "--ck", dir, "--input", dir, "--output", path.join(dir, "out"), "--format", "png16", "--temp", path.join(dir, "tmp"), "--outputs", "fg"]);
    expect(lastLine(bad.stdout)).toMatchObject({ ok: false, error: "bad_input" });
    const range = run(["key", "--ck", dir, "--input", dir, "--output", path.join(dir, "out"), "--format", "png16", "--temp", path.join(dir, "tmp"), "--despill", "2"]);
    expect(lastLine(range.stdout)).toMatchObject({ ok: false, error: "bad_input", message: expect.stringContaining("--despill") });
  });

  it.skipIf(!python)("probe says import_failed when torch is not there, and still names the model files it looked for", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ckpy-"));
    tmpDirs.push(dir);
    const r = run(["probe", "--ck", dir]);
    // a Python with no torch: ok false; one with torch: ok true and no GPU is needed to say the files are absent
    const a = lastLine(r.stdout);
    expect(a.weights_ok).toBe(false);
    expect(Object.keys(a.weights as object).sort()).toEqual(["corridorkey", "cradio", "foundation_stats", "moge", "rvm"]);
    expect(a.code_present).toBe(false);
    if (a.ok === false) expect(a.error).toBe("import_failed");
  });
});
