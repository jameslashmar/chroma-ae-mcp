/**
 * The panel's two decisions that live in common.js: whether the service answering /health belongs
 * to another After Effects (two copies of one version share an install folder, so the process
 * decides when both pids are known), and what the header shows for the open project.
 */
import { createRequire } from "node:module";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");
const require = createRequire(import.meta.url);
const common = require(path.join(repoRoot, "panel", "client", "common.js")) as Record<string, any>;

const WIN_DIR = "C:\\Program Files\\Adobe\\Adobe After Effects 2026\\Support Files";

describe("isOtherInstance", () => {
  it("two copies in one folder with different After Effects pids are different instances", () => {
    expect(common.isOtherInstance({ ae_pid: 5000, host_path: WIN_DIR }, { aePid: 6000, hostPath: WIN_DIR })).toBe(true);
  });

  it("the same pid is the same instance, even if the path is spelled differently", () => {
    expect(common.isOtherInstance({ ae_pid: 5000, host_path: WIN_DIR }, { aePid: 5000, hostPath: WIN_DIR.toLowerCase().split("\\").join("/") + "/" })).toBe(false);
    // pid wins over the path: the same process cannot be two installs
    expect(common.isOtherInstance({ ae_pid: 5000, host_path: "/a" }, { aePid: 5000, hostPath: "/b" })).toBe(false);
    // and different pids win over an equal path
    expect(common.isOtherInstance({ ae_pid: 1, host_path: "/a" }, { aePid: 2, hostPath: "/a" })).toBe(true);
  });

  it("with one pid unknown the install folders decide, ignoring case, slashes and a trailing slash", () => {
    expect(common.isOtherInstance({ ae_pid: null, host_path: WIN_DIR }, { aePid: 6000, hostPath: WIN_DIR })).toBe(false);
    expect(common.isOtherInstance({ ae_pid: 5000, host_path: WIN_DIR }, { aePid: null, hostPath: WIN_DIR.toUpperCase() })).toBe(false);
    expect(common.isOtherInstance({ host_path: "/Applications/Adobe After Effects 2026" }, { hostPath: "/Applications/Adobe After Effects 2025/" })).toBe(true);
    expect(common.isOtherInstance({ ae_pid: 5000, host_path: "C:\\x" }, { aePid: undefined, hostPath: "c:/X/" })).toBe(false);
  });

  it("assumes the same when nothing can be compared", () => {
    expect(common.isOtherInstance({ ae_pid: null, host_path: null }, { aePid: null, hostPath: WIN_DIR })).toBe(false);
    expect(common.isOtherInstance({ ae_pid: null, host_path: WIN_DIR }, { aePid: null, hostPath: null })).toBe(false);
    expect(common.isOtherInstance({}, {})).toBe(false);
    expect(common.isOtherInstance(null, { aePid: 1, hostPath: "x" })).toBe(false);
    expect(common.isOtherInstance({ ae_pid: 1 }, undefined)).toBe(false);
  });
});

describe("parseProjectReply", () => {
  it("reads a Windows path, with a drive letter and with a share", () => {
    expect(common.parseProjectReply("F:D:\\Jobs\\spot\\intro.aep")).toEqual({ name: "intro.aep", path: "D:\\Jobs\\spot\\intro.aep" });
    expect(common.parseProjectReply("F:\\\\server\\share\\intro v2.aep")).toEqual({ name: "intro v2.aep", path: "\\\\server\\share\\intro v2.aep" });
  });

  it("reads a macOS path", () => {
    expect(common.parseProjectReply("F:/Users/someone/Movies/intro.aep")).toEqual({ name: "intro.aep", path: "/Users/someone/Movies/intro.aep" });
  });

  it("keeps non-ASCII letters, percent signs and spaces as they are (fsName is not URI-encoded)", () => {
    expect(common.parseProjectReply("F:/Users/a/Proje Ağustos %20 ışık çalışma.aep")).toEqual({
      name: "Proje Ağustos %20 ışık çalışma.aep",
      path: "/Users/a/Proje Ağustos %20 ışık çalışma.aep",
    });
    expect(common.parseProjectReply("F:C:\\Üretim\\100% final.aepx")?.name).toBe("100% final.aepx");
  });

  it("an unsaved project is Untitled project with no path", () => {
    expect(common.parseProjectReply("N:")).toEqual({ name: "Untitled project", path: null });
  });

  it("returns null when it cannot be read", () => {
    for (const bad of ["", "E:", "EvalScript error.", "F:", "F:/folder/", "F:C:\\folder\\", "undefined", "null", undefined, null, 42]) {
      expect(common.parseProjectReply(bad as any)).toBeNull();
    }
  });
});

describe("PROJECT_SCRIPT", () => {
  it("is a read only ES3 expression guarded by try/catch, using fsName", () => {
    const src: string = common.PROJECT_SCRIPT;
    expect(src).toContain("try");
    expect(src).toContain("catch");
    expect(src).toContain("app.project.file");
    expect(src).toContain("fsName");
    expect(src).not.toMatch(/\b(let|const|class)\b|=>|`|beginUndoGroup|\.name\b/);
  });

  it("answers what parseProjectReply expects, run against fake app objects", () => {
    const run = (app: unknown) => new Function("app", "return " + common.PROJECT_SCRIPT)(app);
    expect(run({ project: { file: { fsName: "/x/intro.aep" } } })).toBe("F:/x/intro.aep");
    expect(run({ project: { file: null } })).toBe("N:");
    expect(run({})).toBe("E:");
    expect(run(undefined)).toBe("E:");
  });
});
