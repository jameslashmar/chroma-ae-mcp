import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { ToolContext } from "../src/tools/common.js";
import { arbOfFfx, cryptoNameHash, readCryptomatteArb } from "../src/tools/ext/cryptomatte-math.js";
import { cryptomatteTools, defaultEffectName, readCryptoLayers, type CryptoSourceInfo } from "../src/tools/ext/cryptomatte.js";
import { AUTO_CHECKPOINT_TOOLS } from "../src/tools/ext/receipts.js";
import { ALL_TOOLS } from "../src/tools/registry.js";
import { FAMILIES } from "../src/tool-families.js";
import { groupOf } from "../src/toolsets.js";

const tmpDirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-crypto-tool-"));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// ---------- an EXR header on disk ----------

const cstr = (s: string) => Buffer.concat([Buffer.from(s, "latin1"), Buffer.alloc(1)]);
function attr(name: string, type: string, value: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeInt32LE(value.length, 0);
  return Buffer.concat([cstr(name), cstr(type), size, value]);
}
function writeExr(file: string, layers: Array<{ key: string; name: string; names?: string[] }>): void {
  const head = Buffer.alloc(8);
  head.writeInt32LE(20000630, 0);
  head.writeUInt32LE(2, 4);
  const channels: string[] = [];
  const attrs: Buffer[] = [];
  for (const l of layers) {
    for (let k = 0; k < 3; k++) for (const c of ["R", "G", "B", "A"]) channels.push(`${l.name}0${k}.${c}`);
    attrs.push(attr(`cryptomatte/${l.key}/name`, "string", Buffer.from(l.name)));
    if (l.names) attrs.push(attr(`cryptomatte/${l.key}/manifest`, "string", Buffer.from(JSON.stringify(Object.fromEntries(l.names.map((n) => [n, cryptoNameHash(n)]))))));
  }
  const ch = Buffer.concat([
    ...channels.map((n) => {
      const rest = Buffer.alloc(16);
      rest.writeInt32LE(2, 0);
      rest.writeInt32LE(1, 8);
      rest.writeInt32LE(1, 12);
      return Buffer.concat([cstr(n), rest]);
    }),
    Buffer.alloc(1),
  ]);
  fs.writeFileSync(file, Buffer.concat([head, attr("channels", "chlist", ch), ...attrs, Buffer.alloc(1), Buffer.alloc(64)]));
}

const NAMES = ["SCENE.CAMERA.Cam.BG", "SCENE.DEVICE.Outer Shell.Shell_back", "SCENE.DEVICE.Outer Shell.Screen", "SCENE.DEVICE.Outer Shell.Bottom Button"];

function source(file: string | null, over: Partial<CryptoSourceInfo> = {}): CryptoSourceInfo {
  return {
    comp_id: 1,
    layer_id: 7,
    layer_index: 1,
    layer_name: "render.exr",
    locked: false,
    source_kind: "footage",
    footage: file ? { id: 3, name: path.basename(file), path: file, still: true, missing: false } : null,
    effects: [],
    effect_count: 0,
    ...over,
  };
}

/** The Cryptomatte effect as the read-back lists it. */
const cryptoFx = (index: number, name: string, output: number) => ({
  index,
  name,
  matchName: "Cryptomatte",
  enabled: true,
  params: [
    { index: 1, name: "Settings", matchName: "Cryptomatte-0001", path: ["Settings"], type: "custom", settable: false },
    { index: 2, name: "Output", matchName: "Cryptomatte-0002", path: ["Output"], type: "1d", settable: true, value: output },
  ],
});

/** A PanelHost whose AE answers from a script of results, recording each call and its arguments. */
function fakeAe(results: Record<string, Array<unknown | ((args: any) => unknown)>>) {
  const calls: Array<{ fn: string; args: any }> = [];
  const quarantine = new QuarantineStore(path.join(tempDir(), "quarantine.json"));
  const queue = new SingleWriterQueue();
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")) || "null");
      calls.push({ fn, args });
      if (fn === "checkGuard") return { ok: true, result: { ok: true, project_path: "<unsaved>", comp_id: 1, comp_is_valid: true }, durationMs: 1 };
      const q = results[fn];
      if (!q || q.length === 0) throw new Error(`Unexpected script: ${fn}`);
      const next = q.shift();
      const value = typeof next === "function" ? (next as (a: any) => unknown)(args) : next;
      if (value instanceof Error) return { ok: false, error: { message: value.message, kind: "runtime" } };
      return { ok: true, result: value, durationMs: 1 };
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine };
  return { ctx, calls };
}

const tool = (name: string) => cryptomatteTools.find((t) => t.name === name)!;
const base = { comp_id: 1, layer: { index: 1 } };

describe("Cryptomatte tools", () => {
  it("are registered as a family in the effects group, and the write takes a checkpoint", () => {
    for (const n of ["ae_cryptomatte_list", "ae_cryptomatte_select"]) {
      expect(ALL_TOOLS.some((t) => t.name === n)).toBe(true);
      expect(groupOf(n)).toBe("effects");
    }
    expect(FAMILIES.find((f) => f.name === "ae_cryptomatte")?.actions).toEqual([
      ["list", "ae_cryptomatte_list"],
      ["select", "ae_cryptomatte_select"],
    ]);
    expect(AUTO_CHECKPOINT_TOOLS).toContain("ae_cryptomatte_select");
  });

  it("names the effect after its first object", () => {
    expect(defaultEffectName(["SCENE.DEVICE.Outer Shell.Screen"])).toBe("Cryptomatte: Screen");
    expect(defaultEffectName(["shot.c4d:SCENE.BG.BG light@625cc3deec", "x"])).toBe("Cryptomatte: BG light +1");
  });
});

describe("ae_cryptomatte_list", () => {
  it("lists the layers and the names of an EXR footage layer, with a filter", async () => {
    const dir = tempDir();
    const exr = path.join(dir, "render.exr");
    writeExr(exr, [{ key: "4caa39d", name: "CryptoObject", names: NAMES }]);
    const { ctx } = fakeAe({ cryptomatteSource: [source(exr, { effects: [{ index: 1, name: "Cryptomatte", enabled: true, output: 4 }] })] });
    const out = await tool("ae_cryptomatte_list").handler({ ...base, filter: "outer" }, ctx);
    expect(out.ok).toBe(true);
    expect(out.cryptomatte_layers[0]).toMatchObject({ name: "CryptoObject", levels: 3, manifest: "header", names_count: 4, matching: 3 });
    expect(out.cryptomatte_layers[0].names).toEqual(NAMES.slice(1));
    expect(out.effects).toEqual([{ index: 1, name: "Cryptomatte", enabled: true, output: 4, output_name: "matte_only" }]);
  });

  it("refuses a precomp, a file that is not EXR, and an EXR without Cryptomatte, saying what to do", async () => {
    const dir = tempDir();
    const plain = path.join(dir, "beauty.exr");
    writeExr(plain, []);
    expect(readCryptoLayers(source(null, { source_kind: "comp" }))).toMatchObject({ ok: false, error: "not_exr_footage", message: expect.stringContaining("EXR footage layer itself") });
    expect(readCryptoLayers(source(path.join(dir, "plate.mov")))).toMatchObject({ ok: false, error: "not_exr_footage" });
    expect(readCryptoLayers(source(path.join(dir, "gone.exr")))).toMatchObject({ ok: false, error: "footage_missing" });
    expect(readCryptoLayers(source(plain))).toMatchObject({ ok: false, error: "no_cryptomatte" });
  });

  it("joins the manifests of a sequence's sampled frames", async () => {
    const dir = tempDir();
    for (let f = 0; f < 5; f++) writeExr(path.join(dir, `r_${String(f).padStart(4, "0")}.exr`), [{ key: "aaaaaaa", name: "CryptoObject", names: f < 4 ? ["cube"] : ["cube", "late_ball"] }]);
    const r = readCryptoLayers(source(path.join(dir, "r_0000.exr"), { footage: { id: 3, name: "r_[0000-0004].exr", path: path.join(dir, "r_0000.exr"), still: false, missing: false } }));
    if ("ok" in r) throw new Error(r.message);
    expect(r.files).toHaveLength(3);
    expect(Object.keys(r.layers[0].manifest!)).toEqual(["cube", "late_ball"]);
    expect(r.notes.join(" ")).toContain("first, middle, last");
    expect(r.notes.join(" ")).toContain("whole name with match: 'exact'");
    expect(r.sampled).toBe(true);
    const still = readCryptoLayers(source(path.join(dir, "r_0000.exr")));
    if ("ok" in still) throw new Error(still.message);
    expect(still.sampled).toBe(false);
    expect(still.notes).toEqual([]);
  });
});

describe("ae_cryptomatte_select", () => {
  function setup(layers = [{ key: "4caa39d", name: "CryptoObject", names: NAMES }]) {
    const dir = tempDir();
    const exr = path.join(dir, "render.exr");
    writeExr(exr, layers);
    return exr;
  }

  it("writes the selection into a one-effect preset, applies it guarded, sets Matte Only, checks it and removes the preset", async () => {
    const exr = setup();
    let seenArb: ReturnType<typeof readCryptomatteArb> | null = null;
    let ffxPath = "";
    const { ctx, calls } = fakeAe({
      cryptomatteSource: [source(exr)],
      listLayerEffects: [{ effects: [] }, { effects: [cryptoFx(1, "Cryptomatte: Screen", 4)] }],
      cryptomatteApply: [
        (a: any) => {
          ffxPath = a.ffx_path;
          seenArb = readCryptomatteArb(arbOfFfx(fs.readFileSync(a.ffx_path))!);
          return { comp_id: 1, layer_id: 7, index: 1, name: a.name, matchName: "Cryptomatte", output: a.output, replaced: null, layers_added: 0 };
        },
      ],
    });
    const out = await tool("ae_cryptomatte_select").handler({ ...base, select: ["screen"], expect: { project_path: "<unsaved>" } }, ctx);
    expect(out.applied).toBe(true);
    expect(out.receipt.matches).toBe(true);
    expect(out.selected).toEqual(["SCENE.DEVICE.Outer Shell.Screen"]);
    expect(out.effect).toMatchObject({ index: 1, name: "Cryptomatte: Screen", output: "matte_only" });
    expect(seenArb).toMatchObject({ layer: "CryptoObject", selection: '"SCENE.DEVICE.Outer Shell.Screen"' });
    expect(JSON.parse(seenArb!.manifest)["SCENE.DEVICE.Outer Shell.Screen"]).toBe(cryptoNameHash("SCENE.DEVICE.Outer Shell.Screen"));
    const apply = calls.find((c) => c.fn === "cryptomatteApply")!;
    expect(apply.args).toMatchObject({ output: 4, name: "Cryptomatte: Screen", expect: { project_path: "<unsaved>" } });
    expect(fs.existsSync(ffxPath)).toBe(false);
  });

  it("reports a mismatch when the read-back shows another Output", async () => {
    const exr = setup();
    const { ctx } = fakeAe({
      cryptomatteSource: [source(exr)],
      listLayerEffects: [{ effects: [] }, { effects: [cryptoFx(1, "Cryptomatte: Screen", 1)] }],
      cryptomatteApply: [{ comp_id: 1, layer_id: 7, index: 1, name: "Cryptomatte: Screen", matchName: "Cryptomatte", output: 4, replaced: null, layers_added: 0 }],
    });
    const out = await tool("ae_cryptomatte_select").handler({ ...base, select: ["Screen"], expect: { project_path: "<unsaved>" } }, ctx);
    expect(out.receipt.matches).toBe(false);
    expect(JSON.stringify(out.receipt)).toContain("effect.output");
  });

  it("refuses names that match nothing with the closest ones, before touching After Effects", async () => {
    const exr = setup();
    const { ctx, calls } = fakeAe({ cryptomatteSource: [source(exr)] });
    const out = await tool("ae_cryptomatte_select").handler({ ...base, select: ["Screen", "shell bottom knob"], expect: { project_path: "<unsaved>" } }, ctx);
    expect(out).toMatchObject({ ok: false, error: "names_not_found", applied: false });
    expect(out.unmatched[0].term).toBe("shell bottom knob");
    expect(out.unmatched[0].close).toContain("SCENE.DEVICE.Outer Shell.Bottom Button");
    expect(calls.map((c) => c.fn)).toEqual(["cryptomatteSource"]);
  });

  /** shot_0000..0009.exr: cube and debris_170 / debris_171 in every frame, debris_17 only in frames 2 and 3 (not sampled). */
  function sequence() {
    const dir = tempDir();
    for (let f = 0; f < 10; f++) {
      const names = ["cube", "debris_170", "debris_171", ...(f === 2 || f === 3 ? ["debris_17"] : [])];
      writeExr(path.join(dir, `shot_${String(f).padStart(4, "0")}.exr`), [{ key: "aaaaaaa", name: "CryptoObject", names }]);
    }
    const first = path.join(dir, "shot_0000.exr");
    return { dir, src: source(first, { footage: { id: 3, name: "shot_[0000-0009].exr", path: first, still: false, missing: false } }) };
  }
  /** A fake AE for one select call that applies, recording the selection text the preset carried. */
  function applying(src: CryptoSourceInfo, effectName: string) {
    const seen = { selection: "" };
    const ae = fakeAe({
      cryptomatteSource: [src],
      listLayerEffects: [{ effects: [] }, { effects: [cryptoFx(1, effectName, 4)] }],
      cryptomatteApply: [
        (a: any) => {
          seen.selection = readCryptomatteArb(arbOfFfx(fs.readFileSync(a.ffx_path))!).selection;
          return { comp_id: 1, layer_id: 7, index: 1, name: a.name, matchName: "Cryptomatte", output: a.output, replaced: null, layers_added: 0 };
        },
      ],
    });
    return { ...ae, seen };
  }

  it("on a sequence, a whole name the sampled frames lack goes to the effect as given with match 'exact' (cryptomatte-0)", async () => {
    const { src } = sequence();
    const t = applying(src, "Cryptomatte: cube +1");
    const out = await tool("ae_cryptomatte_select").handler({ ...base, select: ["debris_17", "cube"], match: "exact", expect: { project_path: "<unsaved>" } }, t.ctx);
    expect(out.applied).toBe(true);
    expect(out.receipt.matches).toBe(true);
    expect(out.selected).toEqual(["cube", "debris_17"]);
    expect(t.seen.selection).toBe('"cube", "debris_17"');
    expect(out.terms).toEqual([
      { term: "debris_17", how: "as_given", matched: 1 },
      { term: "cube", how: "exact", matched: 1 },
    ]);
    expect(out.notes.join(" ")).toContain('"debris_17" is not in the manifests of the frames read: passed to the effect as given');
    // A still has every name in its header: a whole name it lacks is still refused.
    const dir = tempDir();
    const exr = path.join(dir, "render.exr");
    writeExr(exr, [{ key: "aaaaaaa", name: "CryptoObject", names: ["cube"] }]);
    const still = fakeAe({ cryptomatteSource: [source(exr)] });
    expect(await tool("ae_cryptomatte_select").handler({ ...base, select: ["debris_17"], match: "exact", expect: { project_path: "<unsaved>" } }, still.ctx)).toMatchObject({
      ok: false,
      error: "names_not_found",
    });
    expect(still.calls.map((c) => c.fn)).toEqual(["cryptomatteSource"]);
  });

  it("on a sequence, 'auto' says when a term only matched a piece of the names read, and a term matching nothing points to 'exact' (cryptomatte-0)", async () => {
    const { src } = sequence();
    const t = applying(src, "Cryptomatte: debris_170 +1");
    const out = await tool("ae_cryptomatte_select").handler({ ...base, select: ["debris_17"], expect: { project_path: "<unsaved>" } }, t.ctx);
    expect(out.selected).toEqual(["debris_170", "debris_171"]);
    expect(out.notes.join(" ")).toContain("\"debris_17\" matched by a word or a piece of the names in the frames read; for the whole name of an object that appears only in other frames, use match: 'exact'.");
    const none = fakeAe({ cryptomatteSource: [src] });
    const refused = await tool("ae_cryptomatte_select").handler({ ...base, select: ["teapot"], expect: { project_path: "<unsaved>" } }, none.ctx);
    expect(refused).toMatchObject({ ok: false, error: "names_not_found", applied: false });
    expect(refused.message).toContain("first, middle and last frames only: for an object that appears only in other frames, give its whole name with match: 'exact'.");
    expect(none.calls.map((c) => c.fn)).toEqual(["cryptomatteSource"]);
  });

  it("asks which Cryptomatte layer when the file has several, and takes the one named", async () => {
    const exr = setup([
      { key: "aaaaaaa", name: "CryptoObject", names: NAMES },
      { key: "bbbbbbb", name: "CryptoMaterial", names: ["glass", "steel"] },
    ]);
    const first = fakeAe({ cryptomatteSource: [source(exr)] });
    expect(await tool("ae_cryptomatte_select").handler({ ...base, select: ["glass"], expect: { project_path: "<unsaved>" } }, first.ctx)).toMatchObject({
      ok: false,
      error: "pick_cryptomatte_layer",
      cryptomatte_layers: ["CryptoObject", "CryptoMaterial"],
    });
    let layer = "";
    const second = fakeAe({
      cryptomatteSource: [source(exr)],
      listLayerEffects: [{ effects: [] }, { effects: [cryptoFx(1, "Glass", 3)] }],
      cryptomatteApply: [
        (a: any) => {
          layer = readCryptomatteArb(arbOfFfx(fs.readFileSync(a.ffx_path))!).layer;
          return { comp_id: 1, layer_id: 7, index: 1, name: a.name, matchName: "Cryptomatte", output: a.output, replaced: null, layers_added: 0 };
        },
      ],
    });
    const out = await tool("ae_cryptomatte_select").handler(
      { ...base, select: ["glass"], cryptomatte_layer: "cryptomaterial", output: "matted_rgba", name: "Glass", expect: { project_path: "<unsaved>" } },
      second.ctx
    );
    expect(out.receipt.matches).toBe(true);
    expect(layer).toBe("CryptoMaterial");
  });

  it("puts the new effect in place of a Cryptomatte effect already on the layer", async () => {
    const exr = setup();
    const { ctx, calls } = fakeAe({
      cryptomatteSource: [source(exr, { effects: [{ index: 2, name: "Old", enabled: true, output: 1 }], effect_count: 2 })],
      listLayerEffects: [{ effects: [{ index: 1, name: "Blur", matchName: "ADBE Gaussian Blur 2", enabled: true, params: [] }, cryptoFx(2, "Old", 1)] }, { effects: [{ index: 1, name: "Blur", matchName: "ADBE Gaussian Blur 2", enabled: true, params: [] }, cryptoFx(2, "Cryptomatte: BG", 4)] }],
      cryptomatteApply: [{ comp_id: 1, layer_id: 7, index: 2, name: "Cryptomatte: BG", matchName: "Cryptomatte", output: 4, replaced: { index: 2, name: "Old" }, layers_added: 0 }],
    });
    const out = await tool("ae_cryptomatte_select").handler({ ...base, select: ["BG"], replace: { name: "Old" }, expect: { project_path: "<unsaved>" } }, ctx);
    expect(out.receipt.matches).toBe(true);
    expect(out.replaced).toEqual({ index: 2, name: "Old" });
    expect(calls.find((c) => c.fn === "cryptomatteApply")!.args.replace).toEqual({ name: "Old" });
    // A non-Cryptomatte effect is refused before any write.
    const again = fakeAe({ cryptomatteSource: [source(exr, { effects: [] })] });
    expect(await tool("ae_cryptomatte_select").handler({ ...base, select: ["BG"], replace: { index: 1 }, expect: { project_path: "<unsaved>" } }, again.ctx)).toMatchObject({ ok: false, error: "not_cryptomatte" });
  });
});

describe("layer name length is in UTF-8 bytes", () => {
  it("refuses a 22-character CJK layer name (66 bytes) with a structured refusal, not a thrown Error", async () => {
    const dir = tempDir();
    const exr = path.join(dir, "a.exr");
    const long = "\u7ed3".repeat(22);
    writeExr(exr, [{ key: "aaaaaaa", name: long, names: NAMES }]);
    const { ctx, calls } = fakeAe({ cryptomatteSource: [source(exr)] });
    const out = await tool("ae_cryptomatte_select").handler({ ...base, select: ["screen"], expect: { project_path: "<unsaved>" } }, ctx);
    expect(out).toMatchObject({ ok: false, error: "layer_name_too_long", applied: false });
    expect(calls.map((c) => c.fn)).toEqual(["cryptomatteSource"]);
  });
  it("the schema takes a 21-character CJK name (63 bytes) and does not cap by characters", () => {
    const schema = tool("ae_cryptomatte_select").schema as any;
    expect(schema.safeParse({ ...base, select: ["a"], expect: { project_path: "x" }, cryptomatte_layer: "\u7ed3".repeat(21) }).success).toBe(true);
  });
});
