// SAM 3 is the person's to install and remove, in the panel: the MCP tool refuses both, and the panel's module
// downloads only with Meta's licence accepted. Fake programs (test/support/fake-seg-machine.ts), no network.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HF_LOGIN_MESSAGE, type InstallDeps } from "../src/segment/install.js";
import { SAM3_BYTES, SAM3_LICENSE, SAM3_MIRROR_REPO, SAM3_MIRROR_REVISION } from "../src/segment/manifest.js";
import { createSam3Panel, type Sam3Panel, type Sam3PanelAnswer, type Sam3PanelView } from "../src/segment/sam3-panel.js";
import { SettingsStore } from "../src/settings.js";
import type { ToolContext } from "../src/tools/common.js";
import { AeSegmentSetupSchema, createSegmentSetupTools } from "../src/tools/ext/segment-setup.js";
import { fakeMachine, waitFor, type MachineOptions } from "./support/fake-seg-machine.js";

const LOCK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "tools", "segment");

// A machine that can run CUDA, whatever the host is: macOS has no CUDA, so the fake machine is a Linux one there.
const CUDA_PLATFORM: NodeJS.Platform = process.platform === "darwin" ? "linux" : process.platform;

let tmp: string;
let home: string;
let dataDir: string;
let root: string;
let helper: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-sam3-panel-"));
  home = path.join(tmp, "home");
  dataDir = path.join(tmp, "data");
  root = path.join(dataDir, "seg");
  for (const d of [home, dataDir, path.join(tmp, "helper")]) fs.mkdirSync(d);
  helper = path.join(tmp, "helper", "chroma_segment.py");
  fs.writeFileSync(helper, "# fake helper\n");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A machine whose helper fetches SAM 3 from the public copy (a small stand-in snapshot, so the pin is a test commit). */
function machine(o: MachineOptions = {}, gone = false) {
  const fetches: string[][] = [];
  const m = fakeMachine(home, {
    platform: CUDA_PLATFORM,
    ...o,
    override: (base, args, call) => {
      if (base !== "python" || args[args.indexOf("--model") + 1] !== "sam3") return undefined;
      if (args[3] === "selftest") return { stdout: [JSON.stringify({ ok: true, iou: 0.95, model: "sam3", device: "cuda" })] };
      fetches.push(args);
      // Like the real helper: an error answer exits 1.
      if (gone && args[args.indexOf("--source") + 1] === "mirror") return { stdout: [JSON.stringify({ ok: false, error: "mirror_gone", message: "RepositoryNotFoundError: 404" })], code: 1 };
      const rev = args[args.indexOf("--revision") + 1];
      return {
        stdout: [JSON.stringify({ ok: true, event: "done", verified: true, problems: [], revision: rev })],
        effect: () => {
          const dir = path.join(call.env.HF_HOME, "hub", `models--${SAM3_MIRROR_REPO.replace("/", "--")}`, "snapshots", rev);
          fs.mkdirSync(dir, { recursive: true });
          for (const f of ["config.json", "model.safetensors", "tokenizer.json", "processor_config.json"]) fs.writeFileSync(path.join(dir, f), "x");
        },
      };
    },
  });
  const deps: Partial<InstallDeps> = { ...m.deps, sam3Revision: "0".repeat(40) };
  return { ...m, deps, fetches };
}

function panel(o: MachineOptions = {}, gone = false, installDeps: Partial<InstallDeps> = {}) {
  const m = machine(o, gone);
  m.deps = { ...m.deps, ...installDeps };
  const settings = new SettingsStore(path.join(dataDir, "settings.json"));
  return { m, settings, sam3: createSam3Panel({ settings, dataDir, installDeps: m.deps, helper, lockDir: LOCK_DIR, timeouts: { killGraceMs: 50 } }) };
}

const view = (a: Sam3PanelAnswer): Sam3PanelView => {
  expect(a.ok).toBe(true);
  return a as Sam3PanelView;
};
/** Polls as the panel does while a download runs. */
async function ended(sam3: Sam3Panel): Promise<Sam3PanelView> {
  const until = Date.now() + 20_000;
  let v = view(await sam3.status());
  while (v.job?.state === "running" && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 10));
    v = view(await sam3.status());
  }
  return v;
}
const settingsFile = () => JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"));

describe("the panel's SAM 3 section", () => {
  it("shows the licence, the size with the runtime, and the public copy before anything is installed", async () => {
    const { sam3, m } = panel();
    const v = view(await sam3.status());
    expect(v).toMatchObject({ installed: false, blocked: null, job: null, accepted_at: null });
    expect(v.license).toMatchObject({ name: SAM3_LICENSE.name, url: SAM3_LICENSE.url });
    expect(v.license.limits.join(" ")).toMatch(/sanctions.*military.*warranty/s);
    expect(v.copy.repo).toBe(SAM3_MIRROR_REPO);
    expect(v.size.sam3_bytes).toBe(SAM3_BYTES);
    // the runtime and SAM 2.1 large come too
    expect(v.size.extra_bytes).toBeGreaterThan(1e9);
    expect(m.downloads).toEqual([]);
  });

  it.each([{}, { accept_license: false }, { accept_license: "true" }])("refuses a download without the licence accepted (%j): nothing downloaded or recorded", async (request) => {
    const { sam3, m, settings } = panel();
    const a = await sam3.download(request);
    expect(a).toMatchObject({ ok: false, error: { kind: "license_not_accepted" } });
    expect(m.sys.calls).toEqual([]);
    expect(m.downloads).toEqual([]);
    expect(settings.get().segment.sam3_license_accepted).toBeUndefined();
    expect(fs.existsSync(root)).toBe(false);
  });

  it("with the licence accepted, records when, installs from the public copy and shows the source", async () => {
    const { sam3, m } = panel();
    view(await sam3.download({ accept_license: true }));
    expect(settingsFile().segment.sam3_license_accepted).toMatchObject({ license: SAM3_LICENSE.name, url: SAM3_LICENSE.url, accepted_at: expect.stringMatching(/^\d{4}-/) });
    const v = await ended(sam3);
    expect(v.job).toMatchObject({ state: "done" });
    expect(v).toMatchObject({ installed: true, usable: true, source: { kind: "mirror", repo: SAM3_MIRROR_REPO, revision: SAM3_MIRROR_REVISION } });
    expect(m.fetches).toHaveLength(1);
    expect(m.fetches[0]).toEqual(expect.arrayContaining(["--source", "mirror"]));
    // and Remove takes SAM 3 away, not the runtime
    const after = view(await sam3.remove());
    expect(after).toMatchObject({ installed: false, source: null });
    expect(fs.existsSync(path.join(root, "state.json"))).toBe(true);
  });

  it("the licence record survives the service starting again and a later save of another setting", () => {
    const file = path.join(dataDir, "settings.json");
    const rec = { license: SAM3_LICENSE.name, url: SAM3_LICENSE.url, accepted_at: "2026-12-20T12:00:00.000Z" };
    new SettingsStore(file).recordSam3LicenseAcceptance(rec);
    const again = new SettingsStore(file);
    expect(again.get().segment.sam3_license_accepted).toEqual(rec);
    again.setSegmentAllowInstall(true);
    expect(settingsFile().segment.sam3_license_accepted).toEqual(rec);
    // A record without the shape the panel writes is not taken.
    fs.writeFileSync(file, JSON.stringify({ segment: { sam3_license_accepted: { license: "x", accepted_at: "not a date" } } }));
    expect(new SettingsStore(file).get().segment.sam3_license_accepted).toBeUndefined();
  });

  it("when the public copy is gone and there is no Hugging Face login, the job fails with the login message", async () => {
    const { sam3, m } = panel({}, true, { hfAccess: async () => ({ checked: true, logged_in: false, access: null }) });
    view(await sam3.download({ accept_license: true }));
    const v = await ended(sam3);
    expect(v.job).toMatchObject({ state: "failed", error: expect.stringContaining(HF_LOGIN_MESSAGE) });
    expect(m.fetches.map((a) => a[a.indexOf("--source") + 1])).toEqual(["mirror"]);
  });

  it("keeps Download off where SAM 3 cannot run, and says why", async () => {
    const { sam3 } = panel({ gpu: null });
    expect(view(await sam3.status()).blocked).toMatchObject({ code: "sam3_device_unsupported", message: expect.stringMatching(/GPU/) });
  });

  it("cancels its running download", async () => {
    const { sam3, m } = panel({ pip: { hang: true } });
    view(await sam3.download({ accept_license: true }));
    await waitFor(() => m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip"));
    const v = view(await sam3.cancel());
    expect(v.job).toMatchObject({ state: "cancelled" });
    expect(v.installed).toBe(false);
  });
});

describe("ae_segment_setup does not install or remove SAM 3", () => {
  function tool(o: MachineOptions = {}) {
    const m = machine(o);
    const settings = new SettingsStore(path.join(dataDir, "settings.json"));
    settings.setSegmentAllowInstall(true);
    const [t] = createSegmentSetupTools({ installDeps: m.deps, helper, lockDir: LOCK_DIR, workers: () => [], onShutdown: () => () => undefined });
    const ctx = { dataDir, settings, bridge: {}, queue: {}, quarantine: {} } as unknown as ToolContext;
    const call = async (args: Record<string, unknown>) => (await t.handler(AeSegmentSetupSchema.parse(args), ctx)) as Record<string, any>;
    return { m, call, settings };
  }

  it.each([{ models: ["sam3"] }, { models: ["large", "sam3"], user_confirmed: true }])("refuses an install with %j before anything runs or is downloaded", async (args) => {
    const { m, call } = tool();
    const out = await call({ action: "install", ...args });
    expect(out).toMatchObject({ ok: false, state: "refused", error: "sam3_install_in_panel" });
    expect(out.message).toContain("panel settings → SAM → tick the SAM 3 licence → Install");
    expect(m.sys.calls).toEqual([]);
    expect(m.downloads).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("refuses to remove SAM 3, by name or with the whole runtime, and leaves it", async () => {
    const { sam3 } = panel();
    view(await sam3.download({ accept_license: true }));
    await ended(sam3);
    const { call } = tool();
    for (const args of [{ models: ["sam3"] }, {}]) {
      const out = await call({ action: "remove", user_confirmed: true, ...args });
      expect(out).toMatchObject({ ok: false, error: "sam3_remove_in_panel" });
      expect(out.message).toMatch(/in the panel only/);
    }
    expect(view(await sam3.status()).installed).toBe(true);
    const st = await call({ probe: false });
    expect(st.sam3).toMatchObject({ installed: true, source: { kind: "mirror", repo: SAM3_MIRROR_REPO }, license: { name: SAM3_LICENSE.name } });
  });
});
