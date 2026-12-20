import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

// The SAM 3 logic of the helper that needs no torch and no model (request checks, choosing instances, the device
// policy, the cache rule, the refusal to fetch without a pinned revision) is run by test/support/helper-check.py with
// whatever Python 3 is on the PATH. Without one the test is skipped; the helper's own runtime is not needed.
function findPython(): string | null {
  const candidates = [process.env.CHROMA_TEST_PYTHON, "python3", "python"].filter((c): c is string => !!c);
  for (const c of candidates) {
    const r = spawnSync(c, ["-I", "-c", "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)"], { encoding: "utf8" });
    if (r.status === 0) return c;
  }
  return null;
}

const python = findPython();
const root = path.resolve(__dirname, "..", "..");

describe("chroma_segment.py SAM 3 logic", () => {
  it.skipIf(!python)("passes its stdlib-only checks", () => {
    const r = spawnSync(python!, ["-I", path.join(root, "server", "test", "support", "helper-check.py"), path.join(root, "panel", "tools", "segment")], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim().split("\n").pop()!).checks).toBeGreaterThan(40);
  });

  it.skipIf(!python)("compiles", () => {
    // in memory: py_compile would leave a __pycache__ folder in panel/tools/segment
    const r = spawnSync(python!, ["-I", "-c", "import sys; compile(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1], 'exec')", path.join(root, "panel", "tools", "segment", "chroma_segment.py")], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
});
