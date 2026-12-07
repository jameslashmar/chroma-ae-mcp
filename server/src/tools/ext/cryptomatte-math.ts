/**
 * server/src/tools/ext/cryptomatte-math.ts
 *
 * The pure part of ae_cryptomatte: reading a Cryptomatte EXR's header (its layers and manifests),
 * picking object names from words or patterns, and writing the selection into After Effects' own
 * Cryptomatte effect.
 *
 * AE's Cryptomatte effect (fnord's, built in) keeps its layer, selection and manifest in one custom
 * parameter ("Settings", CUSTOM_VALUE) that scripts can neither read nor set. Presets carry it, so the
 * selection goes in as a generated .ffx: AE's preset container (RIFX "FaFX") with the effect's own
 * parameter block, measured from AE 26.2, and the custom data block written here. Its layout is the
 * plug-in's CryptomatteArbitraryData (openexrAE, src/Cryptomatte_AE.h): "cry1", 28 reserved bytes,
 * the layer name in 64 bytes, then manifest size, manifest hash, selection size, selection hash
 * (little-endian; sizes count the trailing NUL; MurmurHash3_x86_32, seed 0, over the string and its
 * NUL), then the manifest and the selection. AE hashes them again when it reads the block.
 */

import * as fs from "node:fs";
import * as path from "node:path";

// ---------- MurmurHash3 (x86, 32 bit) ----------

/** MurmurHash3_x86_32, as Cryptomatte hashes names and the plug-in checks its strings. */
export function murmur3_32(data: Uint8Array, seed = 0): number {
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  let h = seed >>> 0;
  const n = data.length;
  const tail = n & ~3;
  for (let i = 0; i < tail; i += 4) {
    let k = (data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24)) >>> 0;
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, c2);
    h ^= k;
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) >>> 0;
  }
  let k = 0;
  const r = n & 3;
  if (r === 3) k ^= data[tail + 2] << 16;
  if (r >= 2) k ^= data[tail + 1] << 8;
  if (r >= 1) {
    k ^= data[tail];
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, c2);
    h ^= k;
  }
  h ^= n;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * A name's Cryptomatte id as the manifest writes it and the plug-in hashes a selected name (its HashName), 8 hex
 * digits: MurmurHash3 of the name, with the lowest exponent bit flipped when the exponent bits are all 0 or all 1,
 * so the id read as a float is never zero, denormal, infinite or NaN.
 */
export function cryptoNameHash(name: string): string {
  let h = murmur3_32(Buffer.from(name, "utf8"));
  const exponent = (h >>> 23) & 255;
  if (exponent === 0 || exponent === 255) h = (h ^ (1 << 23)) >>> 0;
  return h.toString(16).padStart(8, "0");
}

// ---------- EXR header ----------

export interface ExrPart {
  /** Attribute name -> type and raw value. */
  attributes: Map<string, { type: string; value: Buffer }>;
  /** Channel names, in the header's order. */
  channels: string[];
}

export interface ExrHeader {
  multipart: boolean;
  parts: ExrPart[];
}

/** Thrown when the buffer ends inside the header: read more of the file. */
export class ExrHeaderTruncated extends Error {}

const EXR_MAGIC = 20000630;

function cString(buf: Buffer, at: number): { s: string; next: number } {
  const end = buf.indexOf(0, at);
  if (end < 0) throw new ExrHeaderTruncated("header runs past the bytes read");
  return { s: buf.toString("latin1", at, end), next: end + 1 };
}

function channelNames(v: Buffer): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < v.length && v[i] !== 0) {
    const end = v.indexOf(0, i);
    if (end < 0) break;
    out.push(v.toString("utf8", i, end));
    i = end + 1 + 16; // pixel type, pLinear + reserved, xSampling, ySampling
  }
  return out;
}

/** The header of an OpenEXR file (every part of a multi-part one), from its first bytes. */
export function parseExrHeader(buf: Buffer): ExrHeader {
  if (buf.length < 8) throw new ExrHeaderTruncated("file shorter than the EXR preamble");
  if (buf.readInt32LE(0) !== EXR_MAGIC) throw new Error("not an OpenEXR file (bad magic number)");
  const flags = buf.readUInt32LE(4);
  const multipart = (flags & 0x1000) !== 0;
  const parts: ExrPart[] = [];
  let i = 8;
  for (;;) {
    const attributes = new Map<string, { type: string; value: Buffer }>();
    for (;;) {
      if (i >= buf.length) throw new ExrHeaderTruncated("header runs past the bytes read");
      const name = cString(buf, i);
      i = name.next;
      if (name.s === "") break;
      const type = cString(buf, i);
      i = type.next;
      if (i + 4 > buf.length) throw new ExrHeaderTruncated("header runs past the bytes read");
      const size = buf.readInt32LE(i);
      i += 4;
      if (size < 0) throw new Error(`bad attribute size for ${name.s}`);
      if (i + size > buf.length) throw new ExrHeaderTruncated("header runs past the bytes read");
      attributes.set(name.s, { type: type.s, value: buf.subarray(i, i + size) });
      i += size;
    }
    const ch = attributes.get("channels");
    parts.push({ attributes, channels: ch ? channelNames(ch.value) : [] });
    if (!multipart) break;
    if (i >= buf.length) throw new ExrHeaderTruncated("header runs past the bytes read");
    if (buf[i] === 0) break;
  }
  return { multipart, parts };
}

/** Reads a file's EXR header, growing the read until the whole header is in (up to `maxBytes`). */
export function readExrHeader(file: string, maxBytes = 256 * 1024 * 1024): ExrHeader {
  const fd = fs.openSync(file, "r");
  try {
    const total = fs.fstatSync(fd).size;
    let want = Math.min(total, 1024 * 1024);
    for (;;) {
      const buf = Buffer.alloc(want);
      const got = fs.readSync(fd, buf, 0, want, 0);
      try {
        return parseExrHeader(buf.subarray(0, got));
      } catch (e) {
        if (!(e instanceof ExrHeaderTruncated) || want >= total || want >= maxBytes) throw e;
        want = Math.min(total, maxBytes, want * 4);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

// ---------- Cryptomatte layers ----------

export interface CryptoLayer {
  /** The metadata key (cryptomatte/<key>/...). */
  key: string;
  /** The layer name, the channels' prefix (CryptoObject, CryptoMaterial, CryptoMesh...). */
  name: string;
  hash: string | null;
  conversion: string | null;
  /** Object name -> id (8 hex digits); null when the file has none. */
  manifest: Record<string, string> | null;
  manifest_source: "header" | "sidecar" | "none";
  /** The sidecar manifest's path when the header points at one. */
  sidecar?: string;
  /** Rank channel sets found (<name>00, <name>01, ...): two ranks each. */
  levels: number;
  /** A problem reading this layer's manifest. */
  manifest_error?: string;
}

function stringAttr(p: ExrPart, key: string): string | null {
  const a = p.attributes.get(key);
  if (!a) return null;
  return a.value.toString("utf8").replace(/\0+$/, "");
}

function parseManifest(text: string): Record<string, string> {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    // JSON.parse's message quotes a piece of the text: the file is untrusted, so none of it is echoed.
    throw new Error("the manifest is not valid JSON");
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("the manifest is not a JSON object");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v.toLowerCase();
  }
  return out;
}

/** The largest sidecar manifest read (a real one is a few MB at most). */
export const MAX_SIDECAR_BYTES = 64 * 1024 * 1024;

/**
 * Reads a sidecar manifest: a regular file (not a device or a FIFO, which could hang the read) no larger than
 * MAX_SIDECAR_BYTES, and, after symlinks, still inside `dir`. The errors never quote the file.
 */
/** `cap` is for tests (the tool always uses MAX_SIDECAR_BYTES). */
export function readSidecar(file: string, dir: string, cap: number = MAX_SIDECAR_BYTES): string {
  let fd: number | null = null;
  try {
    const real = fs.realpathSync(file);
    if (!isInside(fs.realpathSync(dir), real)) throw new Error("the sidecar manifest resolves outside the EXR's folder");
    fd = fs.openSync(real, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error("the sidecar manifest is not a regular file");
    if (st.size > cap) throw new Error(sidecarTooLarge(cap));
    // Read at most one byte past the cap: a file that grew since the size check is refused, never read whole.
    const chunks: Buffer[] = [];
    let got = 0;
    while (got <= cap) {
      const chunk = Buffer.alloc(Math.min(1024 * 1024, cap + 1 - got));
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
      got += n;
    }
    if (got > cap) throw new Error(sidecarTooLarge(cap));
    return Buffer.concat(chunks).toString("utf8");
  } catch (e) {
    // An fs error carries the resolved path in its message: only its code is passed on.
    const code = (e as NodeJS.ErrnoException)?.code;
    if (typeof code === "string" && /^[A-Z0-9_]+$/.test(code)) throw new Error(`the sidecar manifest could not be read (${code})`);
    throw e;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

const sidecarTooLarge = (cap: number): string => (cap % (1024 * 1024) === 0 ? `the sidecar manifest is larger than ${cap / (1024 * 1024)} MB` : `the sidecar manifest is larger than ${cap} bytes`);

/** Whether `p` is `dir` itself or below it (both absolute). */
function isInside(dir: string, p: string): boolean {
  const rel = path.relative(dir, p);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * The Cryptomatte layers of an EXR header; a sidecar manifest is read next to `exrPath`. The sidecar's name comes
 * from the header, which is untrusted: it must stay inside the EXR's folder. `readFile` is for tests (it is given the
 * confined path); the default also checks the file is regular, small and not a symlink out of the folder.
 */
export function cryptomatteLayers(header: ExrHeader, exrPath: string | null, readFile?: (p: string) => string): CryptoLayer[] {
  const out: CryptoLayer[] = [];
  for (const part of header.parts) {
    const keys = new Set<string>();
    for (const k of part.attributes.keys()) {
      const m = /^cryptomatte\/([^/]+)\/name$/.exec(k);
      if (m) keys.add(m[1]);
    }
    for (const key of keys) {
      const name = stringAttr(part, `cryptomatte/${key}/name`) ?? "";
      if (!name || out.some((l) => l.name === name)) continue;
      const prefix = new Set<string>();
      for (const c of part.channels) {
        const m = /^(.*?)(\d\d)\.(R|r|red)$/.exec(c);
        if (m && m[1] === name) prefix.add(m[2]);
      }
      const layer: CryptoLayer = {
        key,
        name,
        hash: stringAttr(part, `cryptomatte/${key}/hash`),
        conversion: stringAttr(part, `cryptomatte/${key}/conversion`),
        manifest: null,
        manifest_source: "none",
        levels: prefix.size,
      };
      const inHeader = stringAttr(part, `cryptomatte/${key}/manifest`);
      const sidecar = stringAttr(part, `cryptomatte/${key}/manif_file`);
      try {
        if (inHeader !== null && inHeader.trim() !== "") {
          layer.manifest = parseManifest(inHeader);
          layer.manifest_source = "header";
        } else if (sidecar && exrPath) {
          const dir = path.resolve(path.dirname(exrPath));
          const target = path.resolve(dir, sidecar);
          if (!isInside(dir, target)) throw new Error("the sidecar manifest's path leaves the EXR's folder: not read");
          layer.sidecar = target;
          layer.manifest = parseManifest(readFile ? readFile(target) : readSidecar(target, dir));
          layer.manifest_source = "sidecar";
        }
      } catch (e) {
        layer.manifest = null;
        layer.manifest_source = "none";
        layer.manifest_error = e instanceof Error ? e.message : String(e);
      }
      out.push(layer);
    }
  }
  return out;
}

/** The files to read manifests from for a footage file: itself, and the middle and last frame of its sequence. */
export function sequenceSamples(file: string, isStill: boolean, list: (dir: string) => string[] = (d) => fs.readdirSync(d)): string[] {
  if (isStill) return [file];
  const dir = path.dirname(file);
  const base = path.basename(file);
  const m = /^(.*?)(\d+)(\.[^.]+)$/.exec(base);
  if (!m) return [file];
  const [, head, digits, ext] = m;
  const re = new RegExp(`^${head.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d{${digits.length},})${ext.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
  let names: string[];
  try {
    names = list(dir).filter((n) => re.test(n));
  } catch {
    return [file];
  }
  names.sort((a, b) => Number(re.exec(a)![1]) - Number(re.exec(b)![1]));
  if (names.length < 2) return [file];
  const picks = [base, names[Math.floor((names.length - 1) / 2)], names[names.length - 1]];
  return [...new Set(picks)].map((n) => path.join(dir, n));
}

// ---------- Picking names ----------

export type MatchMode = "auto" | "exact";

export interface TermMatch {
  term: string;
  /** How the term matched: the whole name, a pattern, one part of the name, or a piece of it. */
  how: "exact" | "pattern" | "part" | "contains" | "none";
  matched: string[];
}

/** Splits an object name into its parts (scene paths use . / : |). */
export function nameParts(name: string): string[] {
  return name.split(/[./:|\\]+/).filter((s) => s.length > 0);
}

function globRegExp(pattern: string): RegExp {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`, "i");
}

/** The names one term picks. Auto: the exact name, else a pattern (* ?), else a part of the name (case aside), else a piece of it. */
export function matchTerm(all: string[], term: string, mode: MatchMode): TermMatch {
  if (all.includes(term)) return { term, how: "exact", matched: [term] };
  if (mode === "exact") return { term, how: "none", matched: [] };
  if (/[*?]/.test(term)) {
    const re = globRegExp(term);
    const m = all.filter((n) => re.test(n));
    return { term, how: m.length > 0 ? "pattern" : "none", matched: m };
  }
  const t = term.trim().toLowerCase();
  if (t === "") return { term, how: "none", matched: [] };
  const lower = all.filter((n) => n.toLowerCase() === t);
  if (lower.length > 0) return { term, how: "exact", matched: lower };
  const part = all.filter((n) => nameParts(n).some((p) => p.toLowerCase() === t || p.toLowerCase().replace(/@[0-9a-f]+$/, "") === t));
  if (part.length > 0) return { term, how: "part", matched: part };
  const contains = all.filter((n) => n.toLowerCase().includes(t));
  return { term, how: contains.length > 0 ? "contains" : "none", matched: contains };
}

export interface Resolution {
  names: string[];
  terms: TermMatch[];
  excluded: string[];
  unmatched: string[];
}

/** The names the terms pick, less those the exclusions pick, in the manifest's order. */
export function resolveNames(all: string[], select: string[], exclude: string[] = [], mode: MatchMode = "auto"): Resolution {
  const terms = select.map((t) => matchTerm(all, t, mode));
  const picked = new Set(terms.flatMap((t) => t.matched));
  const dropped = new Set(exclude.flatMap((t) => matchTerm(all, t, mode).matched));
  const names = all.filter((n) => picked.has(n) && !dropped.has(n));
  return {
    names,
    terms,
    excluded: all.filter((n) => picked.has(n) && dropped.has(n)),
    unmatched: terms.filter((t) => t.matched.length === 0).map((t) => t.term),
  };
}

/**
 * OPEN QUESTION (not changed on purpose): the plug-in's tokenizer could not be checked, so how it reads a backslash
 * inside a quoted name is unknown. Only a quote is escaped here (and a trailing backslash goes in as an id literal);
 * a backslash elsewhere in a name is passed through as written. Do not "fix" the escaping without testing the plug-in.
 *
 * The plug-in's selection text: every name in double quotes (a quote in a name escaped), joined by ", ". A name
 * that ends in a backslash would escape its own closing quote: the plug-in's tokenizer then throws and the whole
 * selection comes out empty. Such a name goes in as the plug-in's id literal, <8 hex digits> (what its picker writes
 * for an object without a name), which selects the same object.
 */
export function selectionText(names: string[]): string {
  return names.map((n) => (n.endsWith("\\") ? `<${cryptoNameHash(n)}>` : `"${n.replace(/"/g, '\\"')}"`)).join(", ");
}

// ---------- The effect's custom data and the preset ----------

/** The plug-in's longest layer name (MAX_LAYER_NAME_LEN). */
export const MAX_CRYPTO_LAYER_NAME = 63;

/** The Output popup: 1 Colors, 2 Matted Colors, 3 Matted RGBA, 4 Matte Only. */
export const CRYPTO_OUTPUT = { colors: 1, matted_colors: 2, matted_rgba: 3, matte_only: 4 } as const;
export type CryptoOutput = keyof typeof CRYPTO_OUTPUT;

/** The Cryptomatte effect's custom data: the layer, the selection text and the manifest (JSON). */
export function cryptomatteArb(layer: string, selection: string, manifest: string): Buffer {
  const lay = Buffer.from(layer, "utf8");
  if (lay.length > MAX_CRYPTO_LAYER_NAME) throw new Error(`Cryptomatte layer name longer than ${MAX_CRYPTO_LAYER_NAME} bytes: ${layer}`);
  const man = Buffer.concat([Buffer.from(manifest, "utf8"), Buffer.alloc(1)]);
  const sel = Buffer.concat([Buffer.from(selection, "utf8"), Buffer.alloc(1)]);
  const head = Buffer.alloc(116 - 4);
  head.write("cry1", 0, "latin1");
  lay.copy(head, 32);
  head.writeUInt32LE(man.length, 96);
  head.writeUInt32LE(murmur3_32(man), 100);
  head.writeUInt32LE(sel.length, 104);
  head.writeUInt32LE(murmur3_32(sel), 108);
  // The plug-in sizes its handle as sizeof(struct) (116, with a 4-byte data[] at its end) plus the two strings' lengths, so 2 bytes follow the NULs.
  return Buffer.concat([head, man, sel, Buffer.alloc(2)]);
}

/** Reads the layer, selection and manifest back out of the custom data (for checks). */
export function readCryptomatteArb(arb: Buffer): { layer: string; selection: string; manifest: string } {
  if (arb.toString("latin1", 0, 4) !== "cry1") throw new Error("not Cryptomatte data (no cry1 tag)");
  const layerEnd = arb.indexOf(0, 32);
  const layer = arb.toString("utf8", 32, layerEnd < 0 || layerEnd > 96 ? 96 : layerEnd);
  const manSize = arb.readUInt32LE(96);
  const selSize = arb.readUInt32LE(104);
  const manifest = arb.toString("utf8", 112, 112 + manSize - 1);
  const selection = arb.toString("utf8", 112 + manSize, 112 + manSize + selSize - 1);
  return { layer, selection, manifest };
}

// RIFX: 4-byte id, big-endian size, data, a pad byte after odd sizes; LIST data starts with its own 4-byte type.
type RiffNode = { id: string; data: Buffer } | { id: "LIST"; type: string; children: RiffNode[] };

export function parseRiff(buf: Buffer, start: number, end: number): RiffNode[] {
  const out: RiffNode[] = [];
  let i = start;
  while (i + 8 <= end) {
    const id = buf.toString("latin1", i, i + 4);
    const n = buf.readUInt32BE(i + 4);
    if (i + 8 + n > end) throw new Error(`RIFX chunk ${id} runs past its container`);
    if (id === "LIST") out.push({ id: "LIST", type: buf.toString("latin1", i + 8, i + 12), children: parseRiff(buf, i + 12, i + 8 + n) });
    else out.push({ id, data: buf.subarray(i + 8, i + 8 + n) });
    i += 8 + n + (n & 1);
  }
  return out;
}

export function writeRiff(nodes: RiffNode[]): Buffer {
  const parts: Buffer[] = [];
  for (const nd of nodes) {
    const body = "children" in nd ? Buffer.concat([Buffer.from(nd.type, "latin1"), writeRiff(nd.children)]) : nd.data;
    const head = Buffer.alloc(8);
    head.write(nd.id, 0, "latin1");
    head.writeUInt32BE(body.length, 4);
    parts.push(head, body);
    if (body.length & 1) parts.push(Buffer.alloc(1));
  }
  return Buffer.concat(parts);
}

const chunk = (id: string, data: Buffer): RiffNode => ({ id, data });
const list = (type: string, children: RiffNode[]): RiffNode => ({ id: "LIST", type, children });
const u32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0, 0);
  return b;
};
const matchNameBytes = (s: string) => {
  const b = Buffer.alloc(40);
  b.write(s, 0, "latin1");
  return b;
};
const utf8Chunk = (s: string) => {
  const d = Buffer.from(s, "utf8");
  return Buffer.concat([Buffer.from("Utf8", "latin1"), u32(d.length), d]);
};

// The preset container's head and beso blocks, as AE writes them in its own presets (After Effects 2026,
// Presets/Image - Utilities/Magnify & Preserve Alpha.ffx): format version 0x5f, strings in Utf8 chunks.
const FFX_HEAD = Buffer.from("000000030000005f0000000500000000", "hex");
const FFX_BESO = Buffer.from("00000001000000010000000000005da8001df8520000000007800438078004383ff00000000000003ff000000000000000000000ffffffff", "hex");

// The Cryptomatte effect's parameter block (LIST sspc) as After Effects 26.2 saves it on a layer, with the
// plug-in's empty custom data in it. Measured, not documented: a project saved with the effect applied.
const SSPC_TEMPLATE_B64 =
  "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";

/** The effect's matchName. */
export const CRYPTOMATTE_MATCH_NAME = "Cryptomatte";

/** An animation preset (.ffx) holding one Cryptomatte effect with `arb` as its custom data. */
export function cryptomatteFfx(arb: Buffer): Buffer {
  const tpl = Buffer.from(SSPC_TEMPLATE_B64, "base64");
  const sspc = parseRiff(tpl, 0, tpl.length)[0];
  let replaced = 0;
  const visit = (nodes: RiffNode[], inArbs: boolean) => {
    for (const nd of nodes) {
      if ("children" in nd) visit(nd.children, nd.type === "aRbs");
      else if (inArbs && nd.id === "aRbp") {
        (nd as { id: string; data: Buffer }).data = arb;
        replaced++;
      }
    }
  };
  if (!("children" in sspc) || sspc.type !== "sspc") throw new Error("Cryptomatte template is not an sspc block");
  visit([sspc], false);
  if (replaced !== 1) throw new Error(`Cryptomatte template has ${replaced} custom data values, expected 1`);
  const FF = Buffer.from("ffffffff", "hex");
  const besc = list("besc", [
    chunk("beso", FFX_BESO),
    list("tdsp", [chunk("tdot", FF), chunk("tdpl", u32(2)), list("tdsi", [chunk("tdix", FF), chunk("tdmn", matchNameBytes("ADBE Effect Parade"))]), list("tdsi", [chunk("tdix", u32(0)), chunk("tdmn", matchNameBytes(CRYPTOMATTE_MATCH_NAME))])]),
    chunk("tdsn", utf8Chunk("Cryptomatte")),
    list("tdsp", [chunk("tdot", FF), chunk("tdpl", u32(1)), list("tdsi", [chunk("tdix", FF), chunk("tdmn", matchNameBytes("ADBE End of path sentinel"))])]),
    sspc,
  ]);
  const body = Buffer.concat([Buffer.from("FaFX", "latin1"), writeRiff([chunk("head", FFX_HEAD), besc])]);
  return Buffer.concat([Buffer.from("RIFX", "latin1"), u32(body.length), body]);
}

/** The custom data inside a preset made by cryptomatteFfx (for checks). */
export function arbOfFfx(ffx: Buffer): Buffer | null {
  if (ffx.toString("latin1", 0, 4) !== "RIFX" || ffx.toString("latin1", 8, 12) !== "FaFX") return null;
  let found: Buffer | null = null;
  const visit = (nodes: RiffNode[], inArbs: boolean) => {
    for (const nd of nodes) {
      if ("children" in nd) visit(nd.children, nd.type === "aRbs");
      else if (inArbs && nd.id === "aRbp") found = nd.data;
    }
  };
  visit(parseRiff(ffx, 12, ffx.length), false);
  return found;
}
