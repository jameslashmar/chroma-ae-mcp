import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkSam3, hfTokenPath, helperRunEnv, install, installStatus, nodeFs, planInstall, rootLayout, sam3Pin, type HfAccess, type InstallDeps, type InstallState } from "../src/segment/install.js";
import { SAM3_BYTES, SAM3_FILES, SAM3_LICENSE, SAM3_PAGE_URL, SAM3_REVISION, type ModelFile } from "../src/segment/manifest.js";
import { fakeMachine, parentEnv } from "./support/fake-seg-machine.js";

const LOCK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "tools", "segment");
const HOST = process.platform;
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

function writeSnapshot(hfHome: string, rev: string, files = ["config.json", "model.safetensors", "tokenizer.json", "processor_config.json"]): void {
  const dir = path.join(hfHome, "hub", "models--facebook--sam3", "snapshots", rev);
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

describe("planInstall with sam3: login, access, the build's pin, then size and disk", () => {
  it("refuses with hf_login_missing first, and says to use `hf auth login` without taking a token", async () => {
    const m = fakeMachine(home, { freeBytes: 1e9 });
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({ logged_in: false, access: null }), sam3Revision: REV }, lockDir: LOCK_DIR });
    expect(plan.ok).toBe(false);
    // the disk is too small too, but the person can act on the login first
    expect(plan.refusal?.code).toBe("hf_login_missing");
    expect(plan.refusal?.message).toMatch(/hf auth login/);
    expect(plan.refusal?.message).toMatch(/never asks for, takes, prints or stores a token/);
  });

  it("refuses with hf_access_missing when logged in without access: the model page, Meta's manual approval", async () => {
    const m = fakeMachine(home);
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({ access: false }), sam3Revision: REV }, lockDir: LOCK_DIR });
    expect(plan.refusal?.code).toBe("hf_access_missing");
    expect(plan.refusal?.message).toContain(SAM3_PAGE_URL);
    expect(plan.refusal?.message).toMatch(/by hand/);
    expect(plan.refusal?.message).toMatch(/can take time/);
  });

  it("refuses with sam3_revision_unset when this build pins no commit, after login and access pass", async () => {
    const m = fakeMachine(home);
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({}), sam3Revision: null }, lockDir: LOCK_DIR });
    expect(plan.refusal?.code).toBe("sam3_revision_unset");
    expect(plan.refusal?.message).toMatch(/SAM 2\.1 still works/);
  });

  it("then checks the disk as for any model", async () => {
    const m = fakeMachine(home, { freeBytes: 5e9 });
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({}), sam3Revision: REV }, lockDir: LOCK_DIR });
    expect(plan.refusal?.code).toBe("disk_space");
  });

  it("is allowed when everything holds: SAM 2.1 large comes along, and the summary names the licence and the person's own account", async () => {
    const m = fakeMachine(home);
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({}), sam3Revision: REV }, lockDir: LOCK_DIR });
    expect(plan.refusal).toBeUndefined();
    expect(plan.ok).toBe(true);
    expect(plan.models).toEqual(["large", "sam3"]);
    expect(plan.summary).toContain(SAM3_LICENSE.name);
    expect(plan.summary).toContain(SAM3_LICENSE.url);
    expect(plan.summary).toMatch(/not Apache-2\.0/);
    expect(plan.summary).toMatch(/SAM 3 \(about 3\.4 GB\)/);
    expect(plan.sam3?.bytes).toBe(SAM3_BYTES);
    expect(plan.summary).toMatch(/never redistributes/);
    expect(plan.sam3?.page).toBe(SAM3_PAGE_URL);
    expect(plan.sizes?.parts.models.names).toEqual(["large", "sam3"]);
    expect(plan.sizes!.parts.models.download_bytes).toBeGreaterThan(4.3e9);
    expect(plan.notes.join(" ")).toMatch(/fallback/);
  });

  it("does not ask Hugging Face when the weights are already here, and leaves SAM 2.1 plans alone", async () => {
    const m = fakeMachine(home);
    writeSnapshot(rootLayout(root, HOST).hfHome, REV);
    let asked = 0;
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: async () => (asked++, { checked: true, logged_in: false, access: null }), sam3Revision: REV }, lockDir: LOCK_DIR });
    expect(plan.ok).toBe(true);
    expect(asked).toBe(0);
    const plain = await planInstall(root, helper, { deps: { ...m.deps, hfAccess: async () => (asked++, { checked: true, logged_in: false, access: null }) }, lockDir: LOCK_DIR });
    expect(plain.ok).toBe(true);
    expect(plain.models).toEqual(["large"]);
    expect(plain.sam3).toBeUndefined();
    expect(asked).toBe(0);
  });

  it("with no runtime to ask, the login is checked just before the download and the plan says so", async () => {
    const m = fakeMachine(home);
    const plan = await planInstall(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: async () => ({ checked: false, logged_in: null, access: null, note: "The runtime is not installed yet" }), sam3Revision: REV }, lockDir: LOCK_DIR });
    expect(plan.ok).toBe(true);
    expect(plan.notes.join(" ")).toMatch(/not installed yet/);
  });
});

describe("the login's path, never its token", () => {
  it("is the file hf auth login writes, and only for online runs that ask for it", () => {
    const deps = { ...fakeMachine(home).deps, env: { ...parentEnv(HOST), HF_TOKEN: "hf_secret_value" } } as InstallDeps;
    const layout = rootLayout(root, HOST);
    const p = HOST === "win32" ? path.win32 : path.posix;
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

describe("install with sam3 (fake programs)", () => {
  function machine(fetch: (rev: string, call: { env: Record<string, string>; args: string[] }) => { stdout: string[]; effect?: () => void }) {
    const seen: { args: string[]; env: Record<string, string | undefined> }[] = [];
    const m = fakeMachine(home, {
      override: (base, args, call) => {
        if (base === "python" && args[3] === "fetch" && args[args.indexOf("--model") + 1] === "sam3") {
          seen.push({ args, env: call.env });
          return fetch(args[args.indexOf("--revision") + 1], { env: call.env as Record<string, string>, args });
        }
        if (base === "python" && args[3] === "selftest" && args[args.indexOf("--model") + 1] === "sam3") {
          seen.push({ args, env: call.env });
          return { stdout: [JSON.stringify({ ok: true, iou: 0.93, model: "sam3", device: args[args.indexOf("--device") + 1] })] };
        }
        return undefined;
      },
    });
    return { m, seen };
  }
  const good = (rev: string, c: { env: Record<string, string> }) => ({
    stdout: [JSON.stringify({ event: "progress", phase: "download", done: 1, total: 2 }), JSON.stringify({ ok: true, event: "done", verified: true, problems: [], revision: rev })],
    effect: () => writeSnapshot(c.env.HF_HOME, rev),
  });

  it("fetches at the pinned commit with the login's path, checks it, records it and runs SAM 3's own self-test", async () => {
    const { m, seen } = machine(good);
    const out = await install(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({}), sam3Revision: REV }, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ ok: true, status: "complete", models: ["large", "sam3"] });
    const fetchCall = seen.find((s) => s.args[3] === "fetch")!;
    expect(fetchCall.args).toEqual(expect.arrayContaining(["--model", "sam3", "--revision", REV]));
    expect(fetchCall.env.HF_TOKEN_PATH).toBe(hfTokenPath(m.deps as InstallDeps));
    expect(fetchCall.env.HF_HUB_OFFLINE).toBeUndefined();
    const selftest = seen.find((s) => s.args[3] === "selftest")!;
    expect(selftest.env.HF_HUB_OFFLINE).toBe("1");
    expect(selftest.env.HF_TOKEN_PATH).toBeUndefined();
    const state = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8")) as InstallState;
    expect(state.sam3).toMatchObject({ repo: "facebook/sam3", revision: REV, selftest: { ok: true } });
    expect(fs.readFileSync(path.join(rootLayout(root, HOST).hfHome, "hub", "models--facebook--sam3", "refs", "main"), "utf8")).toBe(REV);
    expect(JSON.stringify(state)).not.toMatch(/token/i);
  });

  it("keeps a snapshot already here that matches the manifest's sizes and hashes: no login check, no fetch", async () => {
    const { m, seen } = machine(good);
    writeSnapshot(rootLayout(root, HOST).hfHome, REV);
    let asked = 0;
    const out = await install(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: async () => (asked++, { checked: true, logged_in: false, access: null }), sam3Revision: REV, sam3Files: filesOf() }, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out.error).toBeUndefined();
    expect(out.ok).toBe(true);
    expect(seen.some((s) => s.args[3] === "fetch")).toBe(false);
    expect(asked).toBe(0);
  });

  it("deletes SAM 3 and fails with weights_mismatch when a fetched file does not match the manifest, though the hub's check passed", async () => {
    const { m } = machine(good);
    const files = filesOf().map((f) => (f.path === "model.safetensors" ? { ...f, sha256: "0".repeat(64) } : f));
    const out = await install(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({}), sam3Revision: REV, sam3Files: files }, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out.error).toMatchObject({ code: "weights_mismatch", step: "weights" });
    expect(out.error?.message).toMatch(/does not match the manifest/);
    expect(out.error?.message).toMatch(/model\.safetensors sha256/);
    expect(fs.existsSync(path.join(rootLayout(root, HOST).hfHome, "hub", "models--facebook--sam3"))).toBe(false);
  });

  it("answers the helper's hf_access_missing with the person's steps, and keeps the failure's code", async () => {
    const { m } = machine(() => ({ stdout: [JSON.stringify({ ok: false, error: "hf_access_missing", message: "x" })] }));
    const out = await install(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({}), sam3Revision: REV }, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out.ok).toBe(false);
    expect(out.error).toMatchObject({ code: "hf_access_missing", step: "weights" });
    expect(out.error?.message).toContain(SAM3_PAGE_URL);
  });

  it("deletes SAM 3 and fails with weights_mismatch when the hub's sizes or hashes do not match", async () => {
    const { m } = machine((rev, c) => ({
      stdout: [JSON.stringify({ ok: true, event: "done", verified: false, problems: ["model.safetensors sha256 aa, the hub lists bb"], revision: rev })],
      effect: () => writeSnapshot(c.env.HF_HOME, rev),
    }));
    const out = await install(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({}), sam3Revision: REV }, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out.error).toMatchObject({ code: "weights_mismatch", step: "weights" });
    expect(out.error?.message).toMatch(/sha256 aa/);
    expect(fs.existsSync(path.join(rootLayout(root, HOST).hfHome, "hub", "models--facebook--sam3"))).toBe(false);
  });

  it("refuses at the weights step when the login vanished since the plan (checked again before the download)", async () => {
    let calls = 0;
    const { m, seen } = machine(good);
    const flip: InstallDeps["hfAccess"] = async () => (++calls <= 1 ? { checked: true, logged_in: true, access: true } : { checked: true, logged_in: false, access: null });
    const out = await install(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: flip, sam3Revision: REV }, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out.error).toMatchObject({ code: "hf_login_missing", step: "weights" });
    expect(seen.some((s) => s.args[3] === "fetch")).toBe(false);
  });

  it("a failed SAM 3 self-test is recorded and does not fail the install", async () => {
    const m = fakeMachine(home, {
      override: (base, args, call) => {
        if (base === "python" && args[3] === "fetch" && args[args.indexOf("--model") + 1] === "sam3") return good(args[args.indexOf("--revision") + 1], { env: call.env as Record<string, string> });
        if (base === "python" && args[3] === "selftest" && args[args.indexOf("--model") + 1] === "sam3") return { stdout: [JSON.stringify({ ok: false, error: "failed", message: "boom" })] };
        return undefined;
      },
    });
    const out = await install(root, helper, { models: ["sam3"], deps: { ...m.deps, hfAccess: hf({}), sam3Revision: REV }, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out.ok).toBe(true);
    expect(out.notes.join(" ")).toMatch(/self-test failed/);
    const st = await installStatus(root, helper, { deps: { ...m.deps, hfAccess: hf({}), sam3Revision: REV }, probe: false });
    expect(st.sam3).toMatchObject({ present: true, usable: false });
  });
});

describe("status shows the same facts, never the token", () => {
  it("reports licence, the weights, the login and the access", async () => {
    const m = fakeMachine(home);
    fs.mkdirSync(rootLayout(root, HOST).venv, { recursive: true });
    const py = rootLayout(root, HOST).venvPython;
    fs.mkdirSync(path.dirname(py), { recursive: true });
    fs.writeFileSync(py, "py");
    const st = await installStatus(root, helper, { deps: { ...m.deps, fs: (await import("../src/segment/install.js")).nodeFs, hfAccess: hf({ access: false }) }, probe: true });
    expect(st.sam3.hf).toEqual({ checked: true, logged_in: true, access: false });
    expect(st.sam3.license).toEqual({ name: "SAM License", url: SAM3_LICENSE.url });
    expect(st.sam3.present).toBe(false);
    expect(st.sam3.pinned_revision).toBe(SAM3_REVISION);
    expect(JSON.stringify(st.sam3)).not.toMatch(/hf_[A-Za-z0-9]{10}/);
    const quick = await installStatus(root, helper, { deps: m.deps, probe: false });
    expect(quick.sam3.hf).toBeNull();
  });
});

describe("ae_segment_setup knows sam3", () => {
  it("takes it as a model and describes what only the person can do", async () => {
    const { AeSegmentSetupSchema, createSegmentSetupTools, defaultInstallModels } = await import("../src/tools/ext/segment-setup.js");
    expect(AeSegmentSetupSchema.parse({ action: "install", models: ["sam3"] }).models).toEqual(["sam3"]);
    expect(defaultInstallModels({ model: "sam3" } as never)).toEqual(["sam3"]);
    expect(defaultInstallModels(null)).toEqual(["large"]);
    const desc = createSegmentSetupTools()[0].description;
    for (const part of ["hf_login_missing", "hf_access_missing", "hf auth login", "approved by Meta", "SAM 3.1 is not used", "SAM License"]) expect(desc).toContain(part);
  });
});
