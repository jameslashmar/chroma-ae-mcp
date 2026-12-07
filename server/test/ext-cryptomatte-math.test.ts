import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  arbOfFfx,
  CRYPTO_OUTPUT,
  cryptomatteArb,
  cryptomatteFfx,
  cryptomatteLayers,
  cryptoNameHash,
  ExrHeaderTruncated,
  matchTerm,
  murmur3_32,
  nameParts,
  parseExrHeader,
  parseRiff,
  readCryptomatteArb,
  readSidecar,
  readExrHeader,
  resolveNames,
  selectionText,
  sequenceSamples,
} from "../src/tools/ext/cryptomatte-math.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// ---------- a small EXR header writer for the tests ----------

function cstr(s: string): Buffer {
  return Buffer.concat([Buffer.from(s, "latin1"), Buffer.alloc(1)]);
}
function attr(name: string, type: string, value: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeInt32LE(value.length, 0);
  return Buffer.concat([cstr(name), cstr(type), size, value]);
}
function chlist(names: string[]): Buffer {
  const parts = names.map((n) => {
    const rest = Buffer.alloc(16);
    rest.writeInt32LE(2, 0); // FLOAT
    rest.writeInt32LE(1, 8);
    rest.writeInt32LE(1, 12);
    return Buffer.concat([cstr(n), rest]);
  });
  return Buffer.concat([...parts, Buffer.alloc(1)]);
}
const str = (s: string) => Buffer.from(s, "utf8");

/** A header (no pixel data) with one Cryptomatte layer per entry of `layers`. */
function exrHeader(parts: Array<{ layers: Array<{ key: string; name: string; manifest?: string; sidecar?: string; levels?: number }>; extra?: string[] }>): Buffer {
  const head = Buffer.alloc(8);
  head.writeInt32LE(20000630, 0);
  head.writeUInt32LE(2 | (parts.length > 1 ? 0x1000 : 0), 4);
  const blocks: Buffer[] = [head];
  for (const p of parts) {
    const channels = [...(p.extra ?? ["R", "G", "B", "A"])];
    const attrs: Buffer[] = [];
    for (const l of p.layers) {
      for (let k = 0; k < (l.levels ?? 3); k++) for (const c of ["R", "G", "B", "A"]) channels.push(`${l.name}${String(k).padStart(2, "0")}.${c}`);
      attrs.push(attr(`cryptomatte/${l.key}/name`, "string", str(l.name)));
      attrs.push(attr(`cryptomatte/${l.key}/hash`, "string", str("MurmurHash3_32")));
      attrs.push(attr(`cryptomatte/${l.key}/conversion`, "string", str("uint32_to_float32")));
      if (l.manifest !== undefined) attrs.push(attr(`cryptomatte/${l.key}/manifest`, "string", str(l.manifest)));
      if (l.sidecar !== undefined) attrs.push(attr(`cryptomatte/${l.key}/manif_file`, "string", str(l.sidecar)));
    }
    blocks.push(attr("channels", "chlist", chlist(channels)), attr("compression", "compression", Buffer.from([3])), ...attrs, Buffer.alloc(1));
  }
  if (parts.length > 1) blocks.push(Buffer.alloc(1));
  return Buffer.concat(blocks);
}

const NAMES = [
  "SCENE.CAMERA.Cam.BG.Cache.BG",
  "SCENE.DEVICE.Outer Shell.Shell_back",
  "SCENE.DEVICE.Outer Shell.Bottom Button",
  "SCENE.DEVICE.Outer Shell.Screen",
  "shot.c4d:SCENE.CAMERA.Cam.BG.BG light@625cc3deecdfd3c798",
];
const manifestOf = (names: string[]) => JSON.stringify(Object.fromEntries(names.map((n) => [n, cryptoNameHash(n)])));

describe("murmur3_32", () => {
  it("matches the reference values and Cryptomatte's ids", () => {
    expect(murmur3_32(Buffer.alloc(0))).toBe(0);
    expect(murmur3_32(Buffer.from("hello"))).toBe(0x248bfa47);
    // The plug-in's hash of an empty string with its NUL, as After Effects 26.2 saved it.
    expect(murmur3_32(Buffer.alloc(1))).toBe(0x514e28b7);
    // A Redshift manifest's id for this name.
    expect(cryptoNameHash("SCENE_06.SCENE.DEVICE.Outer Shell.Screen")).toBe("4d6c3525");
    // An id whose exponent bits are all 1 (murmur 7fc74713, a NaN) or all 0 (8071e77c, a denormal) has the lowest
    // exponent bit flipped, as the Cryptomatte spec and the plug-in's HashName do.
    expect(murmur3_32(Buffer.from("obj_213"))).toBe(0x7fc74713);
    expect(cryptoNameHash("obj_213")).toBe("7f474713");
    expect(murmur3_32(Buffer.from("obj_456"))).toBe(0x8071e77c);
    expect(cryptoNameHash("obj_456")).toBe("80f1e77c");
  });
});

/**
 * The ids the Cryptomatte plug-in selects for a selection text: a port of its quotedTokenize, deQuote,
 * GetHashIfLiteral and HashName (fnord's ProEXR, src/aftereffects/Cryptomatte_AE.cpp). Its Update() swallows the
 * tokenizer's throw with the selection already cleared, so a throw here is an empty selection in After Effects.
 */
function pluginSelects(selection: string): string[] {
  const delims = ", ";
  const tokens: string[] = [];
  let i = 0;
  let inQuotes = false;
  while (i < selection.length && selection[i] !== '"' && delims.includes(selection[i])) i++;
  let last = i;
  while (i < selection.length) {
    if (selection[i] === '"' && (i === 0 || selection[i - 1] !== "\\")) inQuotes = !inQuotes;
    else if (!inQuotes && delims.includes(selection[i])) {
      tokens.push(selection.slice(last, i));
      last = i + 1;
      while (last < selection.length && (selection[last] !== '"' || selection[last - 1] !== "\\") && delims.includes(selection[last])) last++;
      i = last;
      continue;
    }
    i++;
  }
  if (inQuotes) throw new Error("Quoted tokenize error.");
  if (selection.length - last > 0) tokens.push(selection.slice(last));
  return tokens.map((t) => {
    const start = t[0] === '"' ? 1 : 0;
    const end = t.length >= 2 && t[t.length - 1] === '"' && t[t.length - 2] !== "\\" ? t.length - 2 : t.length - 1;
    const name = t.slice(start, end + 1).split('\\"').join('"');
    const literal = name.length === 10 ? /^<([0-9a-fA-F]+)/.exec(name) : null;
    return literal ? parseInt(literal[1], 16).toString(16).padStart(8, "0") : cryptoNameHash(name);
  });
}

describe("EXR header", () => {
  it("reads the Cryptomatte layers, their manifests and rank channels", () => {
    const h = parseExrHeader(exrHeader([{ layers: [{ key: "4caa39d", name: "CryptoMesh", manifest: manifestOf(NAMES), levels: 6 }] }]));
    expect(h.multipart).toBe(false);
    expect(h.parts[0].channels).toContain("CryptoMesh05.A");
    const [layer] = cryptomatteLayers(h, null);
    expect(layer).toMatchObject({ key: "4caa39d", name: "CryptoMesh", hash: "MurmurHash3_32", conversion: "uint32_to_float32", manifest_source: "header", levels: 6 });
    expect(Object.keys(layer.manifest!)).toEqual(NAMES);
    expect(layer.manifest!["SCENE.DEVICE.Outer Shell.Screen"]).toBe(cryptoNameHash("SCENE.DEVICE.Outer Shell.Screen"));
  });

  it("reads every part of a multi-part file, and a sidecar manifest next to it", () => {
    const h = parseExrHeader(
      exrHeader([
        { layers: [{ key: "aaaaaaa", name: "CryptoObject", manifest: manifestOf(["a", "b"]) }] },
        { layers: [{ key: "bbbbbbb", name: "CryptoMaterial", sidecar: "mat_manifest.json" }], extra: [] },
      ])
    );
    expect(h.multipart).toBe(true);
    expect(h.parts).toHaveLength(2);
    const read: string[] = [];
    const layers = cryptomatteLayers(h, path.join("shots", "a.0001.exr"), (p) => {
      read.push(p);
      return manifestOf(["steel", "glass"]);
    });
    expect(layers.map((l) => [l.name, l.manifest_source])).toEqual([
      ["CryptoObject", "header"],
      ["CryptoMaterial", "sidecar"],
    ]);
    expect(read).toEqual([path.resolve("shots", "mat_manifest.json")]);
    expect(Object.keys(layers[1].manifest!)).toEqual(["steel", "glass"]);
  });

  it("says when a manifest cannot be read, and keeps the layer", () => {
    const h = parseExrHeader(exrHeader([{ layers: [{ key: "ccccccc", name: "CryptoAsset", manifest: "{not json" }] }]));
    const [layer] = cryptomatteLayers(h, null);
    expect(layer.manifest).toBeNull();
    expect(layer.manifest_source).toBe("none");
    expect(layer.manifest_error).toBeTruthy();
  });

  it("asks for more bytes when the header is cut, and refuses a file that is not EXR", () => {
    const full = exrHeader([{ layers: [{ key: "4caa39d", name: "CryptoMesh", manifest: manifestOf(NAMES) }] }]);
    expect(() => parseExrHeader(full.subarray(0, full.length - 40))).toThrow(ExrHeaderTruncated);
    expect(() => parseExrHeader(Buffer.from("not an exr file at all"))).toThrow(/not an OpenEXR/);
  });

  it("reads a header bigger than the first read (a large manifest) from disk", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-crypto-"));
    tmpDirs.push(dir);
    const many = Array.from({ length: 30000 }, (_, i) => `SCENE.PROPS.prop_${i}.mesh_with_a_long_name`);
    const file = path.join(dir, "big.exr");
    fs.writeFileSync(file, Buffer.concat([exrHeader([{ layers: [{ key: "dddddd1", name: "CryptoObject", manifest: manifestOf(many) }] }]), Buffer.alloc(4096)]));
    expect(fs.statSync(file).size).toBeGreaterThan(1024 * 1024);
    const [layer] = cryptomatteLayers(readExrHeader(file), file);
    expect(Object.keys(layer.manifest!)).toHaveLength(30000);
  });

  it("samples the first, middle and last frame of a sequence", () => {
    const files = ["r_0000.exr", "r_0001.exr", "r_0002.exr", "r_0003.exr", "r_0004.exr", "other.exr"];
    const got = sequenceSamples(path.join("seq", "r_0000.exr"), false, () => files);
    expect(got).toEqual([path.join("seq", "r_0000.exr"), path.join("seq", "r_0002.exr"), path.join("seq", "r_0004.exr")]);
    expect(sequenceSamples(path.join("seq", "r_0000.exr"), true, () => files)).toEqual([path.join("seq", "r_0000.exr")]);
  });
});

describe("picking names", () => {
  it("splits scene paths into parts", () => {
    expect(nameParts("shot.c4d:SCENE.CAMERA.Cam.BG.BG light@625cc3")).toEqual(["shot", "c4d", "SCENE", "CAMERA", "Cam", "BG", "BG light@625cc3"]);
  });

  it("takes the exact name, then a pattern, then a part of the name, then a piece of it", () => {
    expect(matchTerm(NAMES, "SCENE.DEVICE.Outer Shell.Screen", "auto")).toMatchObject({ how: "exact", matched: ["SCENE.DEVICE.Outer Shell.Screen"] });
    expect(matchTerm(NAMES, "screen", "auto")).toMatchObject({ how: "part", matched: ["SCENE.DEVICE.Outer Shell.Screen"] });
    expect(matchTerm(NAMES, "*Outer Shell.*", "auto").matched).toHaveLength(3);
    expect(matchTerm(NAMES, "BG", "auto")).toMatchObject({ how: "part", matched: [NAMES[0], NAMES[4]] });
    expect(matchTerm(NAMES, "bg light", "auto")).toMatchObject({ how: "part", matched: [NAMES[4]] });
    expect(matchTerm(NAMES, "butt", "auto")).toMatchObject({ how: "contains", matched: ["SCENE.DEVICE.Outer Shell.Bottom Button"] });
    expect(matchTerm(NAMES, "screen", "exact")).toMatchObject({ how: "none", matched: [] });
    expect(matchTerm(NAMES, "teapot", "auto")).toMatchObject({ how: "none", matched: [] });
  });

  it("joins the terms, drops the exclusions, keeps the manifest's order and lists what matched nothing", () => {
    const r = resolveNames(NAMES, ["Screen", "*Outer Shell.*", "teapot"], ["Shell_back"]);
    expect(r.names).toEqual(["SCENE.DEVICE.Outer Shell.Bottom Button", "SCENE.DEVICE.Outer Shell.Screen"]);
    expect(r.excluded).toEqual(["SCENE.DEVICE.Outer Shell.Shell_back"]);
    expect(r.unmatched).toEqual(["teapot"]);
    expect(r.terms.map((t) => t.how)).toEqual(["part", "pattern", "none"]);
  });

  it("writes the plug-in's selection text: every name quoted, a quote in a name escaped", () => {
    expect(selectionText(["a b", 'say "hi"'])).toBe('"a b", "say \\"hi\\""');
  });

  it("writes a name ending in a backslash as the plug-in's id literal, so the plug-in keeps the whole selection (cryptomatte-1)", () => {
    const names = ["Screen", "C:\\scenes\\prop\\", "a b, c", 'say "hi"', "back\\slash\\inside", 'q\\"', "x\\\\", "  padded  "];
    const sel = selectionText(names);
    expect(sel).toContain(`"Screen", <${cryptoNameHash("C:\\scenes\\prop\\")}>, "a b, c"`);
    expect(sel.endsWith(`<${cryptoNameHash("x\\\\")}>, "  padded  "`)).toBe(true);
    // The plug-in parses it without throwing and selects every object meant, each by its name's id.
    expect(pluginSelects(sel)).toEqual(names.map(cryptoNameHash));
    // The name quoted escapes its own closing quote: the plug-in's tokenizer throws, and nothing is selected.
    expect(() => pluginSelects('"Screen", "C:\\scenes\\prop\\"')).toThrow("Quoted tokenize error.");
  });
});

describe("the effect's custom data and the preset", () => {
  it("lays the data out as the plug-in does, and reads back", () => {
    const empty = cryptomatteArb("", "", "");
    expect(empty).toHaveLength(116);
    expect(empty.toString("latin1", 0, 4)).toBe("cry1");
    // From the layer field on, what After Effects 26.2 saved for a fresh effect (its reserved bytes are not set).
    expect(empty.subarray(32).toString("hex")).toBe("00".repeat(64) + "01000000b7284e5101000000b7284e5100000000");
    const arb = cryptomatteArb("CryptoMesh", selectionText(["SCENE.DEVICE.Outer Shell.Screen"]), manifestOf(NAMES));
    expect(arb.readUInt32LE(96)).toBe(Buffer.byteLength(manifestOf(NAMES)) + 1);
    expect(arb.readUInt32LE(100)).toBe(murmur3_32(Buffer.concat([Buffer.from(manifestOf(NAMES)), Buffer.alloc(1)])));
    expect(readCryptomatteArb(arb)).toEqual({ layer: "CryptoMesh", selection: '"SCENE.DEVICE.Outer Shell.Screen"', manifest: manifestOf(NAMES) });
    expect(() => cryptomatteArb("L".repeat(64), "", "")).toThrow(/longer than 63/);
  });

  it("puts the data in a preset AE can apply: one Cryptomatte effect, sizes consistent", () => {
    const arb = cryptomatteArb("CryptoObject", '"glass"', manifestOf(["glass", "steel"]));
    const ffx = cryptomatteFfx(arb);
    expect(ffx.toString("latin1", 0, 4)).toBe("RIFX");
    expect(ffx.readUInt32BE(4)).toBe(ffx.length - 8);
    expect(ffx.toString("latin1", 8, 12)).toBe("FaFX");
    expect(arbOfFfx(ffx)).toEqual(arb);
    const tree = parseRiff(ffx, 12, ffx.length);
    expect(tree.map((n) => ("type" in n ? `LIST ${n.type}` : n.id))).toEqual(["head", "LIST besc"]);
    const besc = tree[1] as { children: Array<{ id: string; type?: string }> };
    expect(besc.children.map((n) => (n.id === "LIST" ? `LIST ${n.type}` : n.id))).toEqual(["beso", "LIST tdsp", "tdsn", "LIST tdsp", "LIST sspc"]);
    expect(ffx.includes(Buffer.from("Cryptomatte-0002"))).toBe(true);
    // A longer selection makes a bigger preset, still consistent.
    const big = cryptomatteFfx(cryptomatteArb("CryptoObject", selectionText(Array.from({ length: 200 }, (_, i) => `obj_${i}`)), "{}"));
    expect(big.readUInt32BE(4)).toBe(big.length - 8);
  });

  it("names the Output menu's items", () => {
    expect(CRYPTO_OUTPUT).toEqual({ colors: 1, matted_colors: 2, matted_rgba: 3, matte_only: 4 });
  });
});

describe("sidecar manifest confinement", () => {
  const withSidecar = (sidecar: string) =>
    parseExrHeader(exrHeader([{ layers: [{ key: "bbbbbbb", name: "CryptoMaterial", sidecar }] }]));
  const mkdir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-crypto-sc-"));
    tmpDirs.push(d);
    return d;
  };
  it("refuses a sidecar path that leaves the EXR's folder, without reading it", () => {
    const dir = mkdir();
    const read: string[] = [];
    for (const sc of ["../../x.json", path.resolve(dir, "..", "elsewhere.json"), "sub/../../up.json"]) {
      const [l] = cryptomatteLayers(withSidecar(sc), path.join(dir, "a.exr"), (p) => (read.push(p), "{}"));
      expect(l.manifest).toBeNull();
      expect(l.manifest_error).toMatch(/leaves the EXR's folder/);
    }
    expect(read).toEqual([]);
  });
  it("reads a sidecar inside the folder, refuses a directory, and never quotes the file in its error", () => {
    const dir = mkdir();
    fs.writeFileSync(path.join(dir, "ok.json"), JSON.stringify({ steel: "1" }));
    fs.writeFileSync(path.join(dir, "secret.json"), "SECRET-PASSWORD-123 not json");
    fs.mkdirSync(path.join(dir, "adir"));
    const exr = path.join(dir, "a.exr");
    expect(cryptomatteLayers(withSidecar("ok.json"), exr)[0].manifest).toEqual({ steel: "1" });
    const bad = cryptomatteLayers(withSidecar("secret.json"), exr)[0];
    expect(bad.manifest_error).toBeTruthy();
    expect(bad.manifest_error).not.toContain("SECRET");
    expect(cryptomatteLayers(withSidecar("adir"), exr)[0].manifest_error).toMatch(/not a regular file/);
  });
  it("refuses a sidecar that is a symlink pointing outside the EXR's folder (a file link, and a folder link on Windows)", () => {
    const dir = mkdir();
    const outside = mkdir();
    fs.writeFileSync(path.join(outside, "real.json"), JSON.stringify({ steel: "1" }));
    const exr = path.join(dir, "a.exr");
    let made = 0;
    try {
      fs.symlinkSync(path.join(outside, "real.json"), path.join(dir, "link.json"));
      made++;
      const l = cryptomatteLayers(withSidecar("link.json"), exr)[0];
      expect(l.manifest).toBeNull();
      expect(l.manifest_error).toMatch(/resolves outside the EXR's folder/);
    } catch (e) {
      // Windows without the right to make file symlinks (EPERM): the folder link below still covers the check.
      if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
    }
    // a folder inside the EXR's folder that is a link (a junction on Windows) to somewhere else
    fs.symlinkSync(outside, path.join(dir, "sub"), "junction");
    made++;
    const viaDir = cryptomatteLayers(withSidecar("sub/real.json"), exr)[0];
    expect(viaDir.manifest).toBeNull();
    expect(viaDir.manifest_error).toMatch(/resolves outside the EXR's folder/);
    expect(made).toBeGreaterThan(0);
  });
  it("refuses a sidecar over 64 MB by its size, before reading it (a file extended to that size, never written out)", () => {
    const dir = mkdir();
    const big = path.join(dir, "big.json");
    fs.writeFileSync(big, "{}");
    fs.truncateSync(big, 64 * 1024 * 1024 + 1);
    const l = cryptomatteLayers(withSidecar("big.json"), path.join(dir, "a.exr"))[0];
    expect(l.manifest).toBeNull();
    // the size message, not a parse error: a read of those zero bytes would have said the manifest is not JSON
    expect(l.manifest_error).toMatch(/larger than 64 MB/);
  });
  it("reads a sidecar whose name starts with two dots, and an fs error names its code, never the path", () => {
    const dir = mkdir();
    fs.writeFileSync(path.join(dir, "..manifest.json"), JSON.stringify({ steel: "1" }));
    const exr = path.join(dir, "a.exr");
    expect(cryptomatteLayers(withSidecar("..manifest.json"), exr)[0].manifest).toEqual({ steel: "1" });
    const gone = cryptomatteLayers(withSidecar("missing.json"), exr)[0];
    expect(gone.manifest).toBeNull();
    expect(gone.manifest_error).toMatch(/\(ENOENT\)/);
    expect(gone.manifest_error).not.toContain(dir);
    expect(gone.manifest_error).not.toContain("missing.json");
  });
  it("reads at most the limit: a file under it and one exactly at it are read, one byte over is refused", () => {
    const dir = mkdir();
    const at = (n: number, name: string) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, `{"a":"${"x".repeat(n - 8)}"}`);
      return f;
    };
    expect(readSidecar(at(40, "under.json"), dir, 64)).toHaveLength(40);
    expect(readSidecar(at(64, "exact.json"), dir, 64)).toHaveLength(64);
    expect(() => readSidecar(at(65, "over.json"), dir, 64)).toThrow(/larger than 64 bytes/);
    // more than one read chunk (1 MB each): read whole when it fits
    const big = at(3 * 1024 * 1024 + 5, "chunks.json");
    expect(readSidecar(big, dir, 4 * 1024 * 1024)).toHaveLength(3 * 1024 * 1024 + 5);
    expect(() => readSidecar(big, dir, 3 * 1024 * 1024)).toThrow(/larger than 3 MB/);
  });
  it("a manifest in the header that is not JSON does not quote itself either", () => {
    const h = parseExrHeader(exrHeader([{ layers: [{ key: "ccccccc", name: "CryptoAsset", manifest: "TOPSECRET{" }] }]));
    expect(cryptomatteLayers(h, null)[0].manifest_error).not.toContain("TOPSECRET");
  });
});
