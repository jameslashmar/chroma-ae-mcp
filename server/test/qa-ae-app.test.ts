/** qa/ae-app.mjs: which After Effects a macOS QA script restarts (the one serving the panel, not a fixed year). */
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without types
import { aeYear, pickAeAppMac } from "../../qa/ae-app.mjs";

const proc = (name: string) => `/Applications/${name}/${name}.app/Contents/MacOS/After Effects -psn_0_123`;

describe("qa/ae-app.mjs", () => {
  it("reads the year from AE's version", () => {
    expect(aeYear("27.0x78")).toBe(2027);
    expect(aeYear("26.3.1")).toBe(2026);
    expect(aeYear(null)).toBeNull();
    expect(aeYear("beta")).toBeNull();
  });

  it("restarts the After Effects that is running, not a fixed year", () => {
    expect(pickAeAppMac({ psLines: ["/usr/bin/foo", proc("Adobe After Effects 2027")], aeVersion: "27.0x78", installed: ["Adobe After Effects 2026", "Adobe After Effects 2027"] })).toBe("Adobe After Effects 2027");
    // Two running: the one whose year matches the service's version.
    expect(pickAeAppMac({ psLines: [proc("Adobe After Effects 2026"), proc("Adobe After Effects 2027")], aeVersion: "26.3x87" })).toBe("Adobe After Effects 2026");
    expect(pickAeAppMac({ psLines: [proc("Adobe After Effects (Beta)")], aeVersion: "27.1x5" })).toBe("Adobe After Effects (Beta)");
  });

  it("with none running, the installed year of the version, else the newest", () => {
    const installed = ["Adobe After Effects 2024", "Adobe After Effects 2026", "Adobe After Effects 2027", "Adobe Media Encoder 2027"];
    expect(pickAeAppMac({ psLines: [], aeVersion: "26.3", installed })).toBe("Adobe After Effects 2026");
    expect(pickAeAppMac({ psLines: [], aeVersion: null, installed })).toBe("Adobe After Effects 2027");
    expect(pickAeAppMac({})).toBe("Adobe After Effects 2027");
  });
});
