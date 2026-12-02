import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CUDA_BUILDS,
  DEFAULT_MODEL,
  LOCKS,
  MIN_FREE_BYTES,
  MODELS,
  MODEL_NAMES,
  PYTHON_VERSION,
  UV_ASSETS,
  UV_VERSION,
  estimateSizes,
  lockFor,
  platformKey,
  requiredFreeBytes,
  unsupportedReason,
} from "../src/segment/manifest.js";

const LOCK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "tools", "segment");

describe("segmentation manifest", () => {
  it("pins uv by the release's own sha256 for each platform", () => {
    expect(UV_VERSION).toBe("0.13.12");
    expect(UV_ASSETS["win-x64"].sha256).toBe("12c4aa5774d2924cbc8b9b7a6b351951f9dfc5d7f11995742ed558434114bd1d");
    for (const a of Object.values(UV_ASSETS)) {
      expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(a.url).toBe(`https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${a.target}.${a.archive}`);
      expect(a.bytes).toBeGreaterThan(10_000_000);
      expect(a.strip).toBe(a.archive === "zip" ? 0 : 1);
    }
    expect(PYTHON_VERSION).toBe("3.12.16");
  });

  it("has a lock file for every platform and build that pins the manifest's torch, with a hash on every package", () => {
    for (const spec of Object.values(LOCKS)) {
      const text = fs.readFileSync(path.join(LOCK_DIR, spec.file), "utf8");
      expect(text, spec.file).toMatch(new RegExp(`^torch==${spec.torch.replace(/[.+]/g, "\\$&")} \\\\$`, "m"));
      expect(text, spec.file).toMatch(new RegExp(`^torchvision==${spec.torchvision.replace(/[.+]/g, "\\$&")} \\\\$`, "m"));
      expect(text).toMatch(/^transformers==5\.25\.\d+ \\$/m);
      // The header records the exact command, with this lock's platform and indexes.
      expect(text).toContain("# Exact command, run in panel/tools/segment:");
      expect(text).toContain(`uv pip compile - --python-platform ${spec.python_platform} --python-version 3.12 --generate-hashes --no-build --index-url ${spec.index_url}`);
      for (const u of spec.extra_index_urls) expect(text).toContain(`--extra-index-url ${u}`);
      if (spec.index_strategy !== "first-index") expect(text).toContain(`--index-strategy ${spec.index_strategy}`);
      // Every pinned package is followed by at least one hash.
      const blocks = text.split(/\n(?=[a-z0-9][a-z0-9._-]*==)/i).filter((b) => /^[a-z0-9][a-z0-9._-]*==/i.test(b));
      expect(blocks.length, spec.file).toBe(spec.packages);
      for (const b of blocks) expect(b, b.split("\n")[0]).toMatch(/--hash=sha256:[0-9a-f]{64}/);
      expect(text).not.toMatch(/^opencv/m);
    }
  });

  it("pins each SAM 2.1 model at a commit, with the sizes the spike downloaded", () => {
    expect(MODELS.tiny.bytes).toBe(155_915_242);
    expect(MODELS["base-plus"].bytes).toBe(323_483_484);
    expect(MODELS.large.bytes).toBe(897_904_604);
    for (const name of MODEL_NAMES) {
      const m = MODELS[name];
      expect(m.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(m.repo).toBe(`facebook/sam2.1-hiera-${name}`);
      const weights = m.files.find((f) => f.path === "model.safetensors");
      expect(weights?.sha256).toMatch(/^[0-9a-f]{64}$/);
      for (const f of m.files.filter((f) => f.path.endsWith(".json"))) expect(f.git_oid).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(DEFAULT_MODEL).toEqual({ cuda: "large", mps: "base-plus", cpu: "tiny" });
  });

  it("knows which platforms it cannot serve, and why", () => {
    expect(unsupportedReason("darwin", "x64")).toMatch(/Intel Macs/);
    expect(unsupportedReason("win32", "arm64")).toMatch(/Windows on ARM/);
    expect(unsupportedReason("linux", "arm64")).toMatch(/not supported/);
    expect(platformKey("win32", "x64")).toBe("win-x64");
    expect(platformKey("darwin", "arm64")).toBe("mac-arm64");
    expect(platformKey("linux", "x64")).toBe("linux-x64");
    expect(platformKey("darwin", "x64")).toBeNull();
  });

  it("maps a platform and torch build to its lock, and refuses pairs that do not exist", () => {
    expect(lockFor("win-x64", "cu128")?.file).toBe("req-win-cu128.txt");
    expect(lockFor("win-x64", "cu126")?.file).toBe("req-win-cu126.txt");
    expect(lockFor("win-x64", "cpu")?.file).toBe("req-win-cpu.txt");
    expect(lockFor("linux-x64", "cu128")?.file).toBe("req-linux-cu128.txt");
    expect(lockFor("linux-x64", "cpu")?.file).toBe("req-linux-cpu.txt");
    expect(lockFor("mac-arm64", "mps")?.file).toBe("req-mac-arm64.txt");
    expect(lockFor("mac-arm64", "cpu")).toBeNull();
    expect(lockFor("win-x64", "mps")).toBeNull();
    expect(CUDA_BUILDS.cu128.min_compute_capability).toBe(7.5);
    expect(CUDA_BUILDS.cu126.min_compute_capability).toBe(5.0);
  });

  it("adds up what an install downloads and keeps; free space needs at least 8 GB", () => {
    const win = estimateSizes(LOCKS["win-cu128"], ["large"]);
    expect(win.download_bytes).toBe(UV_ASSETS["win-x64"].bytes + 22_379_892 + LOCKS["win-cu128"].download_bytes + MODELS.large.bytes);
    expect(win.download_bytes / 1e9).toBeGreaterThan(3.7);
    expect(win.download_bytes / 1e9).toBeLessThan(3.9);
    expect(requiredFreeBytes(win)).toBe(MIN_FREE_BYTES);
    const linux = estimateSizes(LOCKS["linux-cu128"], ["large"]);
    expect(requiredFreeBytes(linux)).toBeGreaterThan(MIN_FREE_BYTES);
    expect(estimateSizes(LOCKS["mac-arm64"], ["base-plus"]).download_bytes / 1e9).toBeLessThan(0.6);
  });
});
