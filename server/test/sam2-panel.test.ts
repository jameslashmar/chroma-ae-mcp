// The panel's SAM 2.1 section: the person installs SAM 2.1 and the runtime with their own button (no agent switch,
// no chat), sees what it downloads and where first, and removes it again. Fake programs, no network.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InstallDeps } from "../src/segment/install.js";
import { MODELS, SAM3_MIRROR_REPO } from "../src/segment/manifest.js";
import { createSam2Panel, panelSam2Model, SAM_SUBFOLDER, type Sam2Panel, type Sam2PanelAnswer, type Sam2PanelView } from "../src/segment/sam2-panel.js";
import { createSam3Panel } from "../src/segment/sam3-panel.js";
import { SettingsStore } from "../src/settings.js";
import { fakeMachine, waitFor, type MachineOptions } from "./support/fake-seg-machine.js";

const LOCK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "tools", "segment");
const CUDA_PLATFORM: NodeJS.Platform = process.platform === "darwin" ? "linux" : process.platform;

let tmp: string;
let home: string;
let dataDir: string;
let root: string;
let helper: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-sam2-panel-"));
  home = path.join(tmp, "home");
  dataDir = path.join(tmp, "data");
  root = path.join(dataDir, "seg");
  for (const d of [home, dataDir, path.join(tmp, "helper")]) fs.mkdirSync(d);
  helper = path.join(tmp, "helper", "chroma_segment.py");
  fs.writeFileSync(helper, "# fake helper\n");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A CUDA machine whose helper also fetches SAM 3 from the public copy, for the cases with both sections. */
function machine(o: MachineOptions = {}) {
  const m = fakeMachine(home, {
    platform: CUDA_PLATFORM,
    ...o,
    override: (base, args, call) => {
      if (base !== "python" || args[args.indexOf("--model") + 1] !== "sam3") return o.override?.(base, args, call);
      if (args[3] === "selftest") return { stdout: [JSON.stringify({ ok: true, iou: 0.95, model: "sam3", device: "cuda" })] };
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
  return { ...m, deps };
}

function panels(o: MachineOptions = {}) {
  const m = machine(o);
  const settings = new SettingsStore(path.join(dataDir, "settings.json"));
  const common = { settings, dataDir, installDeps: m.deps, helper, lockDir: LOCK_DIR, timeouts: { killGraceMs: 50 } };
  return { m, settings, sam2: createSam2Panel(common), sam3: createSam3Panel(common) };
}

const view = (a: Sam2PanelAnswer): Sam2PanelView => {
  expect(a.ok).toBe(true);
  return a as Sam2PanelView;
};
/** Polls as the panel does while an install runs. */
async function ended(sam2: Sam2Panel): Promise<Sam2PanelView> {
  const until = Date.now() + 20_000;
  let v = view(await sam2.status());
  while (v.job?.state === "running" && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 10));
    v = view(await sam2.status());
  }
  return v;
}

describe("the panel's SAM 2.1 section", () => {
  it("before anything is installed: what Install downloads, how much, where and on which GPU, with nothing fetched", async () => {
    const { sam2, m } = panels();
    const v = view(await sam2.status());
    expect(v).toMatchObject({ installed: false, runtime: false, model: "large", blocked: null, job: null, folder: root, device: "cuda", disk_bytes: null, sam3_installed: false });
    expect(v.gpu).toMatch(/RTX/);
    expect(v.license.name).toBe("Apache-2.0");
    expect(v.model_page).toBe(`https://huggingface.co/${MODELS.large.repo}`);
    // the runtime (Python, PyTorch) and the large weights
    expect(v.size!.download_bytes).toBeGreaterThan(MODELS.large.bytes + 1e9);
    expect(v.size!.disk_bytes).toBeGreaterThan(v.size!.download_bytes);
    expect(m.downloads).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("installs on the person's click with the agent's switch off, and leaves the switch alone", async () => {
    const { sam2, settings } = panels();
    expect(settings.get().segment.allow_install).toBe(false);
    view(await sam2.install());
    const v = await ended(sam2);
    expect(v.job).toMatchObject({ state: "done" });
    expect(v).toMatchObject({ installed: true, runtime: true, size: null });
    expect(v.disk_bytes).toBeGreaterThan(0);
    expect(settings.get().segment.allow_install).toBe(false);
  });

  it("with the runtime in place, Install fetches only the weights of the size ae_segment runs", async () => {
    const { sam2, settings } = panels();
    view(await sam2.install());
    await ended(sam2);
    settings.updateSegment({ model: "tiny" });
    const v = view(await sam2.status());
    expect(v).toMatchObject({ model: "tiny", installed: false, runtime: true, size: { download_bytes: MODELS.tiny.bytes, disk_bytes: MODELS.tiny.bytes } });
  });

  it("installs the size of the segment.model setting, and large when it names SAM 3 or another repo", () => {
    expect(panelSam2Model({ model: "base-plus" })).toBe("base-plus");
    expect(panelSam2Model({ model: "sam3" })).toBe("large");
    expect(panelSam2Model({ model: "someone/sam2-finetune" })).toBe("large");
    expect(panelSam2Model({ model: null })).toBe("large");
  });

  it("Remove deletes the runtime and the weights", async () => {
    const { sam2 } = panels();
    view(await sam2.install());
    await ended(sam2);
    const v = view(await sam2.remove());
    expect(v).toMatchObject({ installed: false, runtime: false });
    expect(fs.existsSync(path.join(root, "state.json"))).toBe(false);
  });

  it("Remove waits while SAM 3 is installed (it runs on this runtime) and deletes nothing", async () => {
    const { sam2, sam3 } = panels();
    await sam3.download({ accept_license: true });
    const until = Date.now() + 20_000;
    while (Date.now() < until && ((await sam3.status()) as { installed?: boolean }).installed !== true) await new Promise((r) => setTimeout(r, 10));
    const before = view(await sam2.status());
    // SAM 3's download brings SAM 2.1 large and the runtime too
    expect(before).toMatchObject({ installed: true, sam3_installed: true });
    const a = await sam2.remove();
    expect(a).toMatchObject({ ok: false, error: { kind: "sam3_installed", message: expect.stringMatching(/Remove SAM 3 in its section first/) } });
    expect(view(await sam2.status()).installed).toBe(true);
  });

  it("while another install runs (SAM 3's), Install is off and says why, and a click starts nothing", async () => {
    const { sam2, sam3, m } = panels({ pip: { hang: true } });
    await sam3.download({ accept_license: true });
    await waitFor(() => m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip"));
    expect(view(await sam2.status()).blocked).toMatchObject({ code: "install_running" });
    expect(await sam2.install()).toMatchObject({ ok: false, error: { kind: "install_running" } });
    await sam3.cancel();
  });

  it("keeps Install off where the runtime cannot be installed, and says why", async () => {
    const { sam2 } = panels({ freeBytes: 1e9 });
    const v = view(await sam2.status());
    expect(v.blocked).toMatchObject({ code: expect.any(String), message: expect.stringMatching(/GB/) });
  });

  it("the person chooses the folder: an empty or new one as it is, one with other files gets a folder of SAM's own", async () => {
    const { sam2, settings } = panels();
    expect(view(await sam2.status())).toMatchObject({ folder: root, folder_default: true, can_move: true });
    const fresh = path.join(tmp, "D", "SAM here");
    expect(view(await sam2.setFolder({ folder: fresh }))).toMatchObject({ folder: fresh, folder_default: false, can_move: true });
    expect(settings.get().segment.root).toBe(fresh);
    const busy = path.join(tmp, "Models");
    fs.mkdirSync(busy);
    fs.writeFileSync(path.join(busy, "notes.txt"), "the person's own file");
    expect(view(await sam2.setFolder({ folder: busy })).folder).toBe(path.join(busy, SAM_SUBFOLDER));
    // and back to the default
    expect(view(await sam2.setFolder({ folder: null }))).toMatchObject({ folder: root, folder_default: true });
    expect(settings.get().segment.root).toBeNull();
  });

  it("installs into the chosen folder", async () => {
    const { sam2 } = panels();
    const chosen = path.join(tmp, "elsewhere");
    view(await sam2.setFolder({ folder: chosen }));
    view(await sam2.install());
    const v = await ended(sam2);
    expect(v).toMatchObject({ installed: true, folder: chosen, can_move: false });
    expect(fs.existsSync(path.join(chosen, "state.json"))).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("refuses to change the folder while SAM is installed in it (nothing is moved), and a relative path", async () => {
    const { sam2, settings } = panels();
    view(await sam2.install());
    await ended(sam2);
    const a = await sam2.setFolder({ folder: path.join(tmp, "other") });
    expect(a).toMatchObject({ ok: false, error: { kind: "installed_here", message: expect.stringMatching(/Remove it first/) } });
    expect(settings.get().segment.root).toBeNull();
    view(await sam2.remove());
    expect(await sam2.setFolder({ folder: "relative/seg" })).toMatchObject({ ok: false, error: { kind: "invalid_request" } });
    expect(view(await sam2.setFolder({ folder: path.join(tmp, "other") })).folder).toBe(path.join(tmp, "other"));
  });

  it("cancels its running install", async () => {
    const { sam2, m } = panels({ pip: { hang: true } });
    view(await sam2.install());
    await waitFor(() => m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip"));
    const v = view(await sam2.cancel());
    expect(v.job).toMatchObject({ state: "cancelled" });
    expect(v.installed).toBe(false);
  });
});
