/**
 * server/src/tools/ext/ffx-writer.ts
 *
 * The container of After Effects' animation presets (.ffx), shared by the presets this server
 * writes: custom effects (rigeffect-ffx.ts) and Cryptomatte selections (cryptomatte-math.ts).
 * Worked out from AE 26's own presets, not from a published format.
 *
 * A preset is RIFX (RIFF with big-endian sizes) of form type 'FaFX': a 'head' chunk, then one
 * LIST 'besc' holding the effect: 'beso' (the comp and time base it was captured in), the
 * effect's path ('tdsp': the layer's Effects group, then the effect's match name), its instance
 * name ('tdsn'), the end-of-path sentinel, and the effect's own 'sspc' block, which each writer
 * builds itself. The head and the instance name are the caller's: the two writers differ there.
 */

/** A big-endian 32-bit word. */
export function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

/** One chunk: tag, size, data, and a pad byte when the size is odd (the size field excludes it, as in RIFF). */
export function chunk(tag: string, data: Buffer): Buffer {
  const pad = data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([Buffer.from(tag, "latin1"), u32(data.length), data, pad]);
}

/** A LIST: its size counts the 4-byte list type and every child, padding included. */
export function list(type: string, children: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), ...children]);
  return Buffer.concat([Buffer.from("LIST", "latin1"), u32(body.length), body]);
}

/** Text as AE 2023 and later store it in a name chunk: 'Utf8', the byte count, the bytes (no padding). */
export function utf8Text(text: string): Buffer {
  const bytes = Buffer.from(text, "utf8");
  return Buffer.concat([Buffer.from("Utf8", "latin1"), u32(bytes.length), bytes]);
}

/** A match name's field: 40 bytes, NUL-padded, so at most 39 characters. */
export const TDMN_SIZE = 40;

/** A 'tdmn' chunk: a match name in its 40-byte field. */
export function tdmn(name: string): Buffer {
  const bytes = Buffer.from(name, "latin1");
  if (bytes.length >= TDMN_SIZE) throw new Error(`ffx-writer: match name "${name}" is ${bytes.length} bytes; the field holds ${TDMN_SIZE - 1}.`);
  const b = Buffer.alloc(TDMN_SIZE);
  bytes.copy(b, 0);
  return chunk("tdmn", b);
}

export const PARADE_MATCH = "ADBE Effect Parade";
export const SENTINEL_MATCH = "ADBE End of path sentinel";

/** One layer, 23.976 fps time scale, a 1920x1080 comp and layer, pixel aspect 1: what AE's own presets carry. */
export const BESO = Buffer.from(
  "00000001 00000001 00000000 00005da8 001df852 00000000 07800438 07800438 3ff00000 00000000 3ff00000 00000000 00000000 ffffffff".replace(/ /g, ""),
  "hex"
);

const NO_INDEX = 0xffffffff;

/** The effect's path: the layer's Effects group, then the effect, first in it. */
export function effectPath(matchName: string): Buffer {
  return list("tdsp", [
    chunk("tdot", u32(NO_INDEX)),
    chunk("tdpl", u32(2)),
    list("tdsi", [chunk("tdix", u32(NO_INDEX)), tdmn(PARADE_MATCH)]),
    list("tdsi", [chunk("tdix", u32(0)), tdmn(matchName)]),
  ]);
}

/** The path that ends the preset's list of effects. */
export function pathSentinel(): Buffer {
  return list("tdsp", [chunk("tdot", u32(NO_INDEX)), chunk("tdpl", u32(1)), list("tdsi", [chunk("tdix", u32(NO_INDEX)), tdmn(SENTINEL_MATCH)])]);
}

/**
 * A whole preset holding one effect. `head` is the head chunk's data, `tdsn` the instance-name
 * chunk as the caller encodes it, `sspc` the effect's LIST 'sspc' block.
 */
export function oneEffectPreset(parts: { head: Buffer; matchName: string; tdsn: Buffer; sspc: Buffer }): Buffer {
  const besc = list("besc", [chunk("beso", BESO), effectPath(parts.matchName), parts.tdsn, pathSentinel(), parts.sspc]);
  const body = Buffer.concat([Buffer.from("FaFX", "latin1"), chunk("head", parts.head), besc]);
  return Buffer.concat([Buffer.from("RIFX", "latin1"), u32(body.length), body]);
}
