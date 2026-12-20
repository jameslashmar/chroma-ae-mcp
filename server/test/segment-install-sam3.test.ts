import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HF_LOGIN_MESSAGE, cancelInstall, checkSam3, findSam3, hfTokenPath, helperRunEnv, install, installStatus, nodeFs, planInstall, removeSam3, rootLayout, sam3Pin, startInstall, type HfAccess, type InstallDeps, type InstallState } from "../src/segment/install.js";
import { SAM3_BYTES, SAM3_FILES, SAM3_LICENSE, SAM3_MIRROR_REPO, SAM3_MIRROR_REVISION, SAM3_PAGE_URL, SAM3_REVISION, type ModelFile } from "../src/segment/manifest.js";
import { fakeMachine, parentEnv, waitFor } from "./support/fake-seg-machine.js";

const LOCK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "tools", "segment");
const HOST = process.platform;
// A machine that can run CUDA, whatever the host is: macOS has no CUDA, so the fake machine is a Linux one there (same posix paths).
const CUDA_PLATFORM: NodeJS.Platform = HOST === "darwin" ? "linux" : HOST;
const CUDA = { platform: CUDA_PLATFORM } as const;
const REV = "0123456789abcdef0123456789abcdef01234567";
const fastTimeouts = { killGraceMs: 50 };

let tmp: string;
let home: string;
let root: string;
let helper: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-seg-sam3-"));
  home = path.join(tmp, "home");
  root = path.join(tmp, "seg");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(tmp, "helper"));
  helper = path.join(tmp, "helper", "chroma_segment.py");
  fs.writeFileSync(helper, "# fake helper\n");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const hf = (o: Partial<HfAccess>): InstallDeps["hfAccess"] => async () => ({ checked: true, logged_in: true, access: true, ...o });

const contentOf = (f: string): string => (f === "model.safetensors" ? "weights" : "{}");

const META = "facebook/sam3";
const repoDir = (hfHome: string, repo: string): string => path.join(hfHome, "hub", `models--${repo.replace("/", "--")}`);

function writeSnapshot(hfHome: string, rev: string, files = ["config.json", "model.safetensors", "tokenizer.json", "processor_config.json"], repo = META): void {
  const dir = path.join(repoDir(hfHome, repo), "snapshots", rev);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(dir, f), contentOf(f));
}

/** A manifest file list for writeSnapshot's files, pinned the way SAM3_FILES is: sha256 for the weights, git blob ids for the rest. */
function filesOf(names = ["config.json", "model.safetensors", "tokenizer.json", "processor_config.json"]): ModelFile[] {
  return names.map((f) => {
    const body = contentOf(f);
    return f === "model.safetensors"
      ? { path: f, bytes: body.length, sha256: crypto.createHash("sha256").update(body).digest("hex") }
      : { path: f, bytes: body.length, git_oid: crypto.createHash("sha1").update(`blob ${body.length}\0${body}`).digest("hex") };
  });
}

describe("planInstall with sam3: the GPU, then size and disk; no Hugging Face login", () => {
  it("never asks Hugging Face: the public copy needs no login", async () => {
    const m = fakeMachine(home, CUDA);
    let asked = 0;
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: async () => (asked++, { checked: true, logged_in: false, access: null }), sam3Revision: REV }, lockDir: LOCK_DIR });
    expect(plan.ok).toBe(true);
    expect(asked).toBe(0);
  });

  it("refuses without an NVIDIA GPU, and on Apple silicon", async () => {
    const none = fakeMachine(home, { ...CUDA, gpu: null });
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: none.deps, lockDir: LOCK_DIR });
    expect(plan.refusal?.code).toBe("sam3_device_unsupported");
    expect(plan.refusal?.message).toMatch(/NVIDIA GPU/);
    const mac = fakeMachine(home, { platform: "darwin", gpu: null });
    const onMac = await planInstall("/Users/x/seg", helper, { models: ["sam3"], deps: mac.deps, lockDir: LOCK_DIR });
    expect(onMac.refusal?.code).toBe("sam3_device_unsupported");
    expect(onMac.refusal?.message).toMatch(/Apple GPUs/);
    // SAM 2.1 alone is still allowed without a GPU
    expect((await planInstall(root, helper, { deps: none.deps, lockDir: LOCK_DIR })).ok).toBe(true);
  });

  it("then checks the disk as for any model", async () => {
    const m = fakeMachine(home, { ...CUDA, freeBytes: 5e9 });
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({}), sam3Revision: REV }, lockDir: LOCK_DIR });
    expect(plan.refusal?.code).toBe("disk_space");
  });

  it("is allowed when everything holds: SAM 2.1 large comes along, and the summary names the licence and the public copy", async () => {
    const m = fakeMachine(home, CUDA);
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, sam3Revision: REV }, lockDir: LOCK_DIR });
    expect(plan.refusal).toBeUndefined();
    expect(plan.ok).toBe(true);
    expect(plan.models).toEqual(["large", "sam3"]);
    expect(plan.summary).toContain(SAM3_LICENSE.name);
    expect(plan.summary).toContain(SAM3_LICENSE.url);
    expect(plan.summary).toMatch(/not Apache-2\.0/);
    expect(plan.summary).toMatch(/SAM 3 \(about 3\.4 GB\)/);
    expect(plan.sam3?.bytes).toBe(SAM3_BYTES);
    expect(plan.summary).toMatch(/public, unmodified copy of Meta's files \(Madbadx\/sam3-mirror/);
    expect(plan.sam3?.page).toBe(SAM3_PAGE_URL);
    expect(plan.sizes?.parts.models.names).toEqual(["large", "sam3"]);
    expect(plan.sizes!.parts.models.download_bytes).toBeGreaterThan(4.3e9);
    expect(plan.notes.join(" ")).toMatch(/fallback/);
  });

  it("needs no GPU for weights that are already here", async () => {
    const m = fakeMachine(home, { ...CUDA, gpu: null });
    writeSnapshot(rootLayout(root, CUDA_PLATFORM).hfHome, REV);
    expect((await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, sam3Revision: REV }, lockDir: LOCK_DIR })).ok).toBe(true);
  });
});

describe("the login's path, never its token", () => {
  it("is the file hf auth login writes, and only for online runs that ask for it", () => {
    const deps = { ...fakeMachine(home, CUDA).deps, env: { ...parentEnv(CUDA_PLATFORM), HF_TOKEN: "hf_secret_value" } } as InstallDeps;
    const layout = rootLayout(root, CUDA_PLATFORM);
    const p = CUDA_PLATFORM === "win32" ? path.win32 : path.posix;
    expect(hfTokenPath(deps)).toBe(p.join(home, ".cache", "huggingface", "token"));
    const withLogin = helperRunEnv(deps, layout, true, true);
    expect(withLogin.HF_TOKEN_PATH).toBe(hfTokenPath(deps));
    expect(helperRunEnv(deps, layout, true).HF_TOKEN_PATH).toBeUndefined();
    expect(helperRunEnv(deps, layout, false, true).HF_TOKEN_PATH).toBeUndefined();
    expect(JSON.stringify(withLogin)).not.toContain("hf_secret_value");
    expect(hfTokenPath({ ...deps, env: { ...deps.env, HF_TOKEN_PATH: "/x/tok" } } as InstallDeps)).toBe("/x/tok");
    expect(hfTokenPath({ ...deps, env: { ...deps.env, HF_HOME: "/x/hf" } } as InstallDeps)).toBe(p.join("/x/hf", "token"));
  });
});

describe("checkSam3", () => {
  it("wants the config, the weights, a tokenizer file and a processor file", async () => {
    const hfHome = path.join(tmp, "hf");
    expect((await checkSam3(hfHome, (await import("../src/segment/install.js")).nodeFs, HOST, null)).ok).toBe(false);
    writeSnapshot(hfHome, REV, ["config.json", "model.safetensors", "processor_config.json"]);
    const nofs = (await import("../src/segment/install.js")).nodeFs;
    const partial = await checkSam3(hfHome, nofs, HOST, REV);
    expect(partial.ok).toBe(false);
    expect(partial.problems.join(" ")).toMatch(/tokenizer\.json, vocab\.json/);
    writeSnapshot(hfHome, REV);
    expect(await checkSam3(hfHome, nofs, HOST, REV)).toMatchObject({ ok: true, revision: REV });
    // no revision pinned: any complete snapshot counts
    expect((await checkSam3(hfHome, nofs, HOST, null)).ok).toBe(true);
    expect((await checkSam3(hfHome, nofs, HOST, "f".repeat(40))).ok).toBe(false);
  });
});

describe("the pinned SAM 3 snapshot", () => {
  it("is the commit the helper pins, with every file the helper's fetch takes, and never sam3.pt", () => {
    const py = fs.readFileSync(path.join(LOCK_DIR, "chroma_segment.py"), "utf8");
    expect(SAM3_REVISION).toMatch(/^[0-9a-f]{40}$/);
    expect(py).toContain(`SAM3_REVISION = "${SAM3_REVISION}"`);
    const listed = /^SAM3_FILES = \(([^)]*)\)/m.exec(py)![1].split(",").map((x) => x.trim().replace(/^"|"$/g, "")).filter(Boolean);
    expect(listed.sort()).toEqual(SAM3_FILES.map((f) => f.path).sort());
    expect(SAM3_FILES.map((f) => f.path)).not.toContain("sam3.pt");
    expect(SAM3_BYTES).toBe(SAM3_FILES.reduce((s, f) => s + f.bytes, 0));
    expect(SAM3_BYTES).toBe(3_444_996_474);
    for (const f of SAM3_FILES) {
      if (f.path === "model.safetensors") expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      else expect(f.git_oid).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(sam3Pin({})).toEqual({ revision: SAM3_REVISION, files: SAM3_FILES });
    expect(sam3Pin({ sam3Revision: REV })).toEqual({ revision: REV, files: null });
  });

  it("checkSam3 with the pin's files wants each at its size, and with hash its hash", async () => {
    const hfHome = path.join(tmp, "hf");
    const files = filesOf();
    writeSnapshot(hfHome, REV);
    expect(await checkSam3(hfHome, nodeFs, HOST, REV, files)).toMatchObject({ ok: true, present: true, revision: REV, bytes: 2 + 7 + 2 + 2 });
    expect((await checkSam3(hfHome, nodeFs, HOST, REV, files, true)).ok).toBe(true);
    const more = [...files, { path: "vocab.json", bytes: 2, git_oid: files[0].git_oid }];
    const missing = await checkSam3(hfHome, nodeFs, HOST, REV, more);
    expect(missing.ok).toBe(false);
    expect(missing.problems).toEqual(["vocab.json missing"]);
    const dir = path.join(hfHome, "hub", "models--facebook--sam3", "snapshots", REV);
    fs.writeFileSync(path.join(dir, "model.safetensors"), "WEIGHTS");
    const sized = await checkSam3(hfHome, nodeFs, HOST, REV, files);
    expect(sized.ok).toBe(true);
    const hashed = await checkSam3(hfHome, nodeFs, HOST, REV, files, true);
    expect(hashed.ok).toBe(false);
    expect(hashed.problems.join(" ")).toMatch(/model\.safetensors sha256/);
    fs.writeFileSync(path.join(dir, "config.json"), "{ }");
    expect((await checkSam3(hfHome, nodeFs, HOST, REV, files)).problems.join(" ")).toMatch(/config\.json is 3 bytes, expected 2/);
  });
});

describe("install with sam3 (fake programs): the public copy first", () => {
  type Fetch = (source: "mirror" | "meta", rev: string, env: Record<string, string>) => { stdout: string[]; effect?: () => void };
  function machine(fetch: Fetch, selftest: Record<string, unknown> = { ok: true, iou: 0.93 }) {
    const seen: { args: string[]; env: Record<string, string | undefined> }[] = [];
    const m = fakeMachine(home, {
      ...CUDA,
      override: (base, args, call) => {
        const sam3 = base === "python" && args[args.indexOf("--model") + 1] === "sam3";
        if (sam3 && args[3] === "fetch") {
          seen.push({ args, env: call.env });
          return fetch(args[args.indexOf("--source") + 1] as "mirror" | "meta", args[args.indexOf("--revision") + 1], call.env);
        }
        if (sam3 && args[3] === "selftest") {
          seen.push({ args, env: call.env });
          return { stdout: [JSON.stringify({ model: "sam3", device: args[args.indexOf("--device") + 1], ...selftest })] };
        }
        return undefined;
      },
    });
    const fetches = () => seen.filter((x) => x.args[3] === "fetch").map((x) => x.args[x.args.indexOf("--source") + 1]);
    return { m, seen, fetches };
  }
  const repoOf = (source: string): string => (source === "mirror" ? SAM3_MIRROR_REPO : META);
  // Like the real helper: an answer with ok:false exits 1.
  const answer = (o: Record<string, unknown>) => ({ stdout: [JSON.stringify(o)], code: o.ok === false ? 1 : 0 });
  const good: Fetch = (source, rev, env) => ({
    stdout: [JSON.stringify({ event: "progress", phase: "download", done: 1, total: 2 }), JSON.stringify({ ok: true, event: "done", verified: true, problems: [], revision: rev })],
    effect: () => writeSnapshot(env.HF_HOME, rev, undefined, repoOf(source)),
  });
  const goneThen = (next: Fetch): Fetch => (source, rev, env) => (source === "mirror" ? answer({ ok: false, error: "mirror_gone", message: "RepositoryNotFoundError: 404" }) : next(source, rev, env));
  const run = (deps: Partial<InstallDeps>, extra: Partial<InstallDeps> = {}) =>
    install(root, helper, { models: ["sam3"], deps: { ...deps, sam3Revision: REV, ...extra }, lockDir: LOCK_DIR, timeouts: fastTimeouts });
  const stateOf = () => JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8")) as InstallState;
  const hfHome = () => rootLayout(root, CUDA_PLATFORM).hfHome;

  it("fetches the public copy at its pinned commit without any login, records the source and runs SAM 3's self-test", async () => {
    const { m, seen, fetches } = machine(good);
    let asked = 0;
    const out = await run(m.deps, { hfAccess: async () => (asked++, { checked: true, logged_in: false, access: null }) });
    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ ok: true, status: "complete", models: ["large", "sam3"] });
    expect(fetches()).toEqual(["mirror"]);
    expect(asked).toBe(0);
    const fetchCall = seen.find((x) => x.args[3] === "fetch")!;
    expect(fetchCall.args).toEqual(expect.arrayContaining(["--model", "sam3", "--revision", SAM3_MIRROR_REVISION]));
    expect(fetchCall.env.HF_TOKEN_PATH).toBeUndefined();
    expect(fetchCall.env.HF_TOKEN).toBeUndefined();
    const selftest = seen.find((x) => x.args[3] === "selftest")!;
    expect(selftest.env.HF_HUB_OFFLINE).toBe("1");
    expect(stateOf().sam3).toMatchObject({ source: "mirror", repo: SAM3_MIRROR_REPO, revision: SAM3_MIRROR_REVISION, selftest: { ok: true } });
    const st = await installStatus(root, helper, { deps: { ...m.deps, sam3Revision: REV }, probe: false });
    expect(st.sam3).toMatchObject({ present: true, usable: true, source: { kind: "mirror", repo: SAM3_MIRROR_REPO, revision: SAM3_MIRROR_REVISION }, license: { name: SAM3_LICENSE.name, url: SAM3_LICENSE.url } });
    expect(JSON.stringify(stateOf())).not.toMatch(/token/i);
  });

  it("goes to facebook/sam3, with the login, only when the copy is gone", async () => {
    const { m, seen, fetches } = machine(goneThen(good));
    const out = await run(m.deps, { hfAccess: hf({}) });
    expect(out.error).toBeUndefined();
    expect(fetches()).toEqual(["mirror", "meta"]);
    const meta = seen.filter((x) => x.args[3] === "fetch")[1];
    expect(meta.args).toEqual(expect.arrayContaining(["--revision", REV]));
    expect(meta.env.HF_TOKEN_PATH).toBe(hfTokenPath(m.deps as InstallDeps));
    expect(stateOf().sam3).toMatchObject({ source: "meta", repo: META, revision: REV });
    expect(fs.readFileSync(path.join(repoDir(hfHome(), META), "refs", "main"), "utf8")).toBe(REV);
  });

  it("does not fall back when the download merely failed", async () => {
    const { m, fetches } = machine(() => answer({ ok: false, error: "fetch_failed", message: "ConnectError: no route" }));
    let asked = 0;
    const out = await run(m.deps, { hfAccess: async () => (asked++, { checked: true, logged_in: true, access: true }) });
    expect(out.error).toMatchObject({ code: "fetch_failed", step: "weights" });
    expect(out.error?.message).toMatch(/download of SAM 3 from Madbadx\/sam3-mirror failed/);
    expect(fetches()).toEqual(["mirror"]);
    expect(asked).toBe(0);
  });

  it.each([
    ["hf_login_missing", { logged_in: false, access: null }, /hf auth login/],
    ["hf_access_missing", { access: false }, /by hand/],
  ] as const)("in the fallback, refuses with %s and its message, fetching nothing from facebook/sam3", async (code, access, text) => {
    const { m, fetches } = machine(goneThen(good));
    const out = await run(m.deps, { hfAccess: hf(access) });
    expect(out.error).toMatchObject({ code, step: "weights" });
    expect(out.error?.message).toMatch(/public copy of SAM 3 .* is gone/);
    expect(out.error?.message).toMatch(text);
    expect(fetches()).toEqual(["mirror"]);
  });

  it("copy gone (exit 1), then facebook/sam3 behind no login: hf_login_missing with its message, nothing fetched from Meta", async () => {
    const { m, fetches } = machine(goneThen(good));
    const out = await run(m.deps, { hfAccess: hf({ logged_in: false, access: null }) });
    expect(out.error).toMatchObject({ code: "hf_login_missing", step: "weights" });
    expect(out.error?.message).toContain(HF_LOGIN_MESSAGE);
    expect(fetches()).toEqual(["mirror"]);
  });

  it("copy gone (exit 1), then facebook/sam3 answering hf_access_missing with exit 1", async () => {
    const { m, fetches } = machine(goneThen(() => answer({ ok: false, error: "hf_access_missing", message: "gated" })));
    const out = await run(m.deps, { hfAccess: hf({}) });
    expect(out.error).toMatchObject({ code: "hf_access_missing", step: "weights" });
    expect(fetches()).toEqual(["mirror", "meta"]);
  });

  it("the copy answering fetch_failed with exit 1: fetch_failed, facebook/sam3 never tried", async () => {
    const { m, fetches } = machine(() => answer({ ok: false, error: "fetch_failed", message: "ConnectError" }));
    const out = await run(m.deps, { hfAccess: hf({}) });
    expect(out.error).toMatchObject({ code: "fetch_failed", step: "weights" });
    expect(fetches()).toEqual(["mirror"]);
  });

  it("exit 1 with no JSON answer: fetch_failed with the program's last lines", async () => {
    const { m, fetches } = machine(() => ({ stdout: ["Traceback (most recent call last):", "boom in the helper"], code: 1 }));
    const out = await run(m.deps, { hfAccess: hf({}) });
    expect(out.error).toMatchObject({ code: "fetch_failed", step: "weights" });
    expect(out.error?.message).toMatch(/exit 1.*boom in the helper/);
    expect(fetches()).toEqual(["mirror"]);
  });

  it("in the fallback, refuses with sam3_revision_unset when this build pins no commit", async () => {
    const { m, fetches } = machine(goneThen(good));
    const out = await run(m.deps, { hfAccess: hf({}), sam3Revision: null });
    expect(out.error?.code).toBe("sam3_revision_unset");
    expect(fetches()).toEqual(["mirror"]);
  });

  it("answers the helper's hf_access_missing from facebook/sam3 with the person's steps", async () => {
    const { m } = machine(goneThen(() => answer({ ok: false, error: "hf_access_missing", message: "x" })));
    const out = await run(m.deps, { hfAccess: hf({}) });
    expect(out.error).toMatchObject({ code: "hf_access_missing", step: "weights" });
    expect(out.error?.message).toContain(SAM3_PAGE_URL);
  });

  it.each(["mirror", "meta"] as const)("checks a download from %s against SAM3_FILES' sizes and hashes, and deletes a mismatch", async (from) => {
    const { m } = machine(from === "mirror" ? good : goneThen(good));
    const files = filesOf().map((f) => (f.path === "model.safetensors" ? { ...f, sha256: "0".repeat(64) } : f));
    const out = await run(m.deps, { hfAccess: hf({}), sam3Files: files });
    expect(out.error).toMatchObject({ code: "weights_mismatch", step: "weights" });
    expect(out.error?.message).toMatch(/does not match the manifest/);
    expect(out.error?.message).toMatch(/model\.safetensors sha256/);
    expect(fs.existsSync(repoDir(hfHome(), repoOf(from)))).toBe(false);
  });

  it.each(["mirror", "meta"] as const)("deletes a download from %s whose sizes or hashes the hub does not confirm", async (from) => {
    const bad: Fetch = (source, rev, env) => ({ ...answer({ ok: true, event: "done", verified: false, problems: ["model.safetensors sha256 aa, the hub lists bb"] }), effect: () => writeSnapshot(env.HF_HOME, rev, undefined, repoOf(source)) });
    const { m } = machine(from === "mirror" ? bad : goneThen(bad));
    const out = await run(m.deps, { hfAccess: hf({}) });
    expect(out.error).toMatchObject({ code: "weights_mismatch", step: "weights" });
    expect(out.error?.message).toMatch(/sha256 aa/);
    expect(fs.existsSync(repoDir(hfHome(), repoOf(from)))).toBe(false);
  });

  it("keeps a download the hub could not be asked about when the pinned hashes match it, and logs why", async () => {
    const unasked: Fetch = (source, rev, env) => ({ ...answer({ ok: true, event: "done", verified: null, problems: [], hub_error: "ConnectError: timed out" }), effect: () => writeSnapshot(env.HF_HOME, rev, undefined, repoOf(source)) });
    const { m } = machine(unasked);
    const out = await run(m.deps, { sam3Files: filesOf() });
    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ ok: true, status: "complete" });
    expect(stateOf().sam3).toMatchObject({ source: "mirror", repo: SAM3_MIRROR_REPO });
    expect(fs.readFileSync(rootLayout(root, CUDA_PLATFORM).log, "utf8")).toMatch(/could not be asked .*ConnectError: timed out.*checking against the manifest/);
    // and a pinned hash that does not match still deletes it
    fs.rmSync(root, { recursive: true, force: true });
    const again = machine(unasked);
    const bad = await run(again.m.deps, { sam3Files: filesOf().map((f) => (f.path === "model.safetensors" ? { ...f, sha256: "0".repeat(64) } : f)) });
    expect(bad.error).toMatchObject({ code: "weights_mismatch", step: "weights" });
    expect(fs.existsSync(repoDir(hfHome(), SAM3_MIRROR_REPO))).toBe(false);
  });

  it("deletes a download the hub could not be asked about when this build pins no hashes to check it with", async () => {
    const unasked: Fetch = (source, rev, env) => ({ ...answer({ ok: true, event: "done", verified: null, problems: [], hub_error: "ConnectError" }), effect: () => writeSnapshot(env.HF_HOME, rev, undefined, repoOf(source)) });
    const { m } = machine(unasked);
    const out = await run(m.deps, { sam3Files: null });
    expect(out.error).toMatchObject({ code: "weights_mismatch", step: "weights" });
    expect(out.error?.message).toMatch(/could not be asked \(ConnectError\) and this build pins no hashes/);
    expect(fs.existsSync(repoDir(hfHome(), SAM3_MIRROR_REPO))).toBe(false);
  });

  it("keeps a snapshot already here, from either source, that matches the manifest: no fetch", async () => {
    for (const [repo, rev] of [[META, REV], [SAM3_MIRROR_REPO, SAM3_MIRROR_REVISION]]) {
      fs.rmSync(root, { recursive: true, force: true });
      const { m, fetches } = machine(good);
      writeSnapshot(hfHome(), rev, undefined, repo);
      const out = await run(m.deps, { sam3Files: filesOf() });
      expect(out.error).toBeUndefined();
      expect(fetches()).toEqual([]);
      expect(stateOf().sam3).toMatchObject({ repo, revision: rev });
    }
  });

  it("a failed SAM 3 self-test is recorded and does not fail the install", async () => {
    const { m } = machine(good, { ok: false, error: "failed", message: "boom" });
    const out = await run(m.deps);
    expect(out.ok).toBe(true);
    expect(out.notes.join(" ")).toMatch(/self-test failed/);
    const st = await installStatus(root, helper, { deps: { ...m.deps, sam3Revision: REV }, probe: false });
    expect(st.sam3).toMatchObject({ present: true, usable: false });
  });

  it("a cancel during SAM 3's self-test ends the install as cancelled, with no self-test result recorded", async () => {
    const m = fakeMachine(home, {
      ...CUDA,
      override: (base, args, call) => {
        const sam3 = base === "python" && args[args.indexOf("--model") + 1] === "sam3";
        if (sam3 && args[3] === "fetch") return good("mirror", args[args.indexOf("--revision") + 1], call.env);
        if (sam3 && args[3] === "selftest") return { stdout: [], hang: true };
        return undefined;
      },
    });
    const job = startInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, sam3Revision: REV }, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    await waitFor(() => m.sys.calls.some((c) => c.base === "python" && c.args[3] === "selftest" && c.args.includes("sam3")));
    expect((await cancelInstall(root, { platform: CUDA_PLATFORM })).cancelled).toBe(true);
    const out = await job.promise;
    expect(out).toMatchObject({ ok: false, status: "partial", error: { code: "cancelled", step: "selftest" } });
    expect(out.notes.join(" ")).not.toMatch(/self-test failed/);
    expect(stateOf()).toMatchObject({ status: "partial", phase: "cancelled" });
    expect(stateOf().sam3?.selftest).toBeUndefined();
  });

  it("removeSam3 deletes SAM 3 alone, from both sources, and its state entry", async () => {
    const { m } = machine(good);
    await run(m.deps);
    writeSnapshot(hfHome(), REV);
    fs.mkdirSync(path.join(hfHome(), "hub", "models--facebook--sam2.1-hiera-large"), { recursive: true });
    const out = await removeSam3(root, { deps: m.deps });
    expect(out.ok).toBe(true);
    expect(out.removed).toHaveLength(2);
    expect((await findSam3(hfHome(), { fs: nodeFs, platform: HOST, sam3Revision: REV })).present).toBe(false);
    expect(fs.existsSync(path.join(hfHome(), "hub", "models--facebook--sam2.1-hiera-large"))).toBe(true);
    expect(stateOf().sam3).toBeUndefined();
    expect(stateOf().status).toBe("complete");
  });
});

describe("status shows the same facts", () => {
  it("reports the licence, that nothing is installed, and where the person installs it, without asking Hugging Face", async () => {
    const m = fakeMachine(home, CUDA);
    let asked = 0;
    const st = await installStatus(root, helper, { deps: { ...m.deps, hfAccess: async () => (asked++, { checked: true, logged_in: true, access: true }) }, probe: true, lockDir: LOCK_DIR });
    expect(st.sam3.license).toEqual({ name: "SAM License", url: SAM3_LICENSE.url });
    expect(st.sam3).toMatchObject({ present: false, source: null, revision: null, pinned_revision: SAM3_REVISION });
    expect(st.sam3.steps).toMatch(/settings \(gear\) menu/);
    expect(asked).toBe(0);
  });
});

describe("the public copy's pin", () => {
  it("is the same in the manifest and the helper", () => {
    const py = fs.readFileSync(path.join(LOCK_DIR, "chroma_segment.py"), "utf8");
    expect(SAM3_MIRROR_REPO).toBe("Madbadx/sam3-mirror");
    expect(SAM3_MIRROR_REVISION).toBe("75a86d9aefe72dde06902f745ee90884ef5796ce");
    expect(py).toContain(`SAM3_MIRROR_REPO = "${SAM3_MIRROR_REPO}"`);
    expect(py).toContain(`SAM3_MIRROR_REVISION = "${SAM3_MIRROR_REVISION}"`);
  });
});

describe("ae_segment_setup knows sam3", () => {
  it("describes that only the person installs it, and never picks it for an install of its own", async () => {
    const { AeSegmentSetupSchema, createSegmentSetupTools, defaultInstallModels } = await import("../src/tools/ext/segment-setup.js");
    expect(AeSegmentSetupSchema.parse({ action: "install", models: ["sam3"] }).models).toEqual(["sam3"]);
    expect(defaultInstallModels({ model: "sam3" } as never)).toEqual(["large"]);
    expect(defaultInstallModels(null)).toEqual(["large"]);
    const desc = createSegmentSetupTools()[0].description;
    for (const part of ["sam3_install_in_panel", "sam3_remove_in_panel", "panel settings → SAM → tick the SAM 3 licence → Install", "SAM 3.1 is not used", "SAM License"]) expect(desc).toContain(part);
  });
});
