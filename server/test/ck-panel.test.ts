// The panel's CorridorKey row (ck-panel.ts): the view, what blocks it, the licence gate and its record in settings.json,
// the install job, cancel and remove. Fakes only.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetActivityForTests } from "../src/segment/activity.js";
import { CK_ACCEPT_TEXT, CK_LICENSES } from "../src/segment/ck-manifest.js";
import { createCkPanel, type CkPanel, type CkPanelAnswer, type CkPanelView } from "../src/segment/ck-panel.js";
import { readCkState } from "../src/segment/ck-install.js";
import { SettingsStore } from "../src/settings.js";
import { waitFor } from "./support/fake-seg-machine.js";
import { CK_PLATFORM, RTX_20, RTX_6GB, RTX_SMALL, ckMachine, testManifest, writeLock, type CkMachineOptions } from "./support/fake-ck-install-machine.js";

let tmp: string;
let home: string;
let dataDir: string;
let root: string;
let lockDir: string;
let helper: string;

beforeEach(() => {
  resetActivityForTests();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ck-panel-"));
  home = path.join(tmp, "home");
  dataDir = path.join(tmp, "data");
  root = path.join(dataDir, "seg");
  lockDir = path.join(tmp, "locks");
  helper = path.join(lockDir, "chroma_key.py");
  for (const d of [home, dataDir]) fs.mkdirSync(d, { recursive: true });
  writeLock(lockDir);
  fs.writeFileSync(helper, "# fake helper\n");
});
afterEach(() => {
  resetActivityForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function panel(o: CkMachineOptions = {}) {
  const m = ckMachine(home, o);
  const settings = new SettingsStore(path.join(dataDir, "settings.json"));
  const ck = createCkPanel({ settings, dataDir, installDeps: m.deps, helper, lockDir, manifest: testManifest(), timeouts: { killGraceMs: 50 } });
  return { m, settings, ck };
}
const view = (a: CkPanelAnswer): CkPanelView => {
  expect(a.ok, JSON.stringify(a)).toBe(true);
  return a as CkPanelView;
};
async function ended(ck: CkPanel): Promise<CkPanelView> {
  const until = Date.now() + 20_000;
  let v = view(await ck.status());
  while (v.job?.state === "running" && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 10));
    v = view(await ck.status());
  }
  return v;
}
const settingsFile = () => JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"));

describe("the CorridorKey row", () => {
  it("shows what an install would do, the GPU and the four licences, and offers it", async () => {
    const { ck, m } = panel();
    const v = view(await ck.status());
    expect(v).toMatchObject({ installed: false, usable: false, blocked: null, job: null, accepted_at: null, folder: root, sam_installed: false, runtime_shared: false, accept_text: CK_ACCEPT_TEXT });
    expect(v.size?.download_bytes).toBeGreaterThan(0);
    expect(v.gpu).toMatch(/RTX 3080 Ti/);
    expect(v.gpus).toEqual([{ name: expect.stringMatching(/RTX 3080/), memory_mb: 12288, uuid: expect.stringMatching(/^GPU-/) }]);
    expect(v.licenses.map((l) => l.name)).toEqual(CK_LICENSES.map((l) => l.name));
    expect(v.licenses[0].summary).toMatch(/\$20 million/);
    expect(m.requests).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
  });

  it.each([
    ["a Mac", { platform: "darwin" as NodeJS.Platform, gpu: null }, "unsupported_platform"],
    ["no GPU", { gpu: null }, "no_gpu"],
    ["a GPU older than 8.0", { gpu: RTX_20 }, "gpu_too_old"],
    ["a GPU under 8000 MiB", { gpu: RTX_SMALL }, "gpu_too_small"],
    ["a 6 GB GPU", { gpu: RTX_6GB }, "gpu_too_small"],
    ["too little disk", { freeBytes: 2e9 }, "disk_space"],
  ])("is blocked on %s (code %s)", async (_n, o, code) => {
    const { ck, m } = panel(o as CkMachineOptions);
    const v = view(await ck.status());
    expect(v.blocked?.code).toBe(code);
    expect(v.blocked?.message.length).toBeGreaterThan(20);
    // Install is offered to the panel's click either way: the job ends at once with the same reason, and nothing is downloaded
    await ck.install({ accept_license: true });
    const after = await ended(ck);
    expect(after.job).toMatchObject({ state: "failed", error: v.blocked?.message });
    expect(m.requests).toEqual([]);
  });

  it("is blocked in a fleet instance", async () => {
    const m = ckMachine(home);
    const settings = new SettingsStore(path.join(dataDir, "settings.json"));
    const env = { ...(m.deps.env ?? {}), CHROMA_AE_MCP_INSTANCE: "3", CHROMA_AE_MCP_PORT: "3" };
    const ck = createCkPanel({ settings, dataDir, installDeps: { ...m.deps, env }, helper, lockDir });
    expect(view(await ck.status()).blocked?.code).toBe("fleet_instance");
    expect(await ck.install({ accept_license: true })).toMatchObject({ ok: false, error: { kind: "fleet_instance" } });
    expect(await ck.remove()).toMatchObject({ ok: false, error: { kind: "fleet_instance" } });
  });

  it.each([{}, { accept_license: false }, { accept_license: "true" }])("refuses Install without the licence ticked (%j): nothing downloaded or recorded", async (request) => {
    const { ck, m, settings } = panel();
    expect(await ck.install(request)).toMatchObject({ ok: false, error: { kind: "license_not_accepted" } });
    expect(m.sys.calls).toEqual([]);
    expect(m.requests).toEqual([]);
    expect(settings.get().segment.corridorkey_license_accepted).toBeUndefined();
    expect(fs.existsSync(root)).toBe(false);
  });

  it("with the licence ticked, records it in settings.json, installs, and shows installed and usable", async () => {
    const { ck, settings } = panel();
    view(await ck.install({ accept_license: true }));
    expect(settingsFile().segment.corridorkey_license_accepted).toMatchObject({ license: CK_LICENSES[0].name, url: CK_LICENSES[0].url, accepted_at: expect.stringMatching(/^\d{4}-/) });
    const v = await ended(ck);
    expect(v.job).toMatchObject({ state: "done", percent: 100 });
    expect(v).toMatchObject({ installed: true, usable: true, selftest_message: null, size: null, blocked: null });
    expect(v.accepted_at).toBe(settings.get().segment.corridorkey_license_accepted?.accepted_at);
    expect(v.disk_bytes).toBeGreaterThan(0);
    expect((await readCkState(root, CK_PLATFORM))?.license?.accepted_at).toBe(v.accepted_at);
    // the setting survives a restart
    expect(new SettingsStore(path.join(dataDir, "settings.json")).get().segment.corridorkey_license_accepted?.accepted_at).toBe(v.accepted_at);
  });

  it("shows installed but not usable, with the reason, when the self-test failed", async () => {
    const { ck } = panel({ selftest: { stdout: [JSON.stringify({ ok: false, error: "out_of_memory", message: "the card ran out of memory" })], code: 1 } });
    await ck.install({ accept_license: true });
    const v = await ended(ck);
    expect(v).toMatchObject({ installed: true, usable: false });
    expect(v.selftest_message).toMatch(/out_of_memory.*ran out of memory/);
  });

  it("cancels a running install and then offers it again", async () => {
    const { ck, m } = panel({ selftest: { hang: true } });
    await ck.install({ accept_license: true });
    await waitFor(() => m.helperCalls.some((c) => c.cmd === "selftest"));
    expect(view(await ck.status()).job?.state).toBe("running");
    const v = view(await ck.cancel());
    expect(v.job?.state).toBe("cancelled");
    expect(v).toMatchObject({ installed: false, usable: false });
  });

  it("removes CorridorKey, and with it the shared runtime when SAM is not there", async () => {
    const { ck } = panel();
    await ck.install({ accept_license: true });
    await ended(ck);
    const v = view(await ck.remove());
    expect(v).toMatchObject({ installed: false, job: null });
    expect(fs.existsSync(root)).toBe(false);
  });
});
