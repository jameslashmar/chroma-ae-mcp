/**
 * server/src/proof-image.ts
 *
 * A tool can return a proof image with its result: an MCP `image` content part after the JSON text, so
 * the agent sees the picture that was checked without reading a file. The path is ALWAYS returned too
 * (`proof_path` in the result), because a client may not show images and a large proof is path-only.
 *
 * Usage inside a handler, last step before returning:
 *   const part = proofImagePart(picture.proof_path);          // null when too big or not a PNG
 *   return attachImages(result, part ? [part] : []);           // returns `result` itself
 * callToolOnce reads the parts back with takeImages() and passes them to formatToolResponse().
 */
import * as fs from "node:fs";

/** The longest side a returned proof image may have, in pixels. */
export const PROOF_IMAGE_MAX_EDGE = 1024;
/** The largest PNG file a returned proof image may be, in bytes (about 300 KB). */
export const PROOF_IMAGE_MAX_BYTES = 300 * 1024;
/** At most this many image parts go out with one result. */
export const MAX_IMAGE_PARTS = 4;

/** An MCP image content part. */
export interface ImagePart {
  type: "image";
  /** Base64 of the PNG file. */
  data: string;
  mimeType: "image/png";
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The image part for a PNG file, or null when the file is missing, not a PNG, over 1024 px on its long edge or over about 300 KB. Never throws. */
export function proofImagePart(pngPath: string | undefined | null): ImagePart | null {
  try {
    if (typeof pngPath !== "string" || pngPath.length === 0) return null;
    const stat = fs.statSync(pngPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > PROOF_IMAGE_MAX_BYTES) return null;
    const bytes = fs.readFileSync(pngPath);
    if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    // IHDR comes first: width and height are the two big-endian numbers at offsets 16 and 20.
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width === 0 || height === 0 || Math.max(width, height) > PROOF_IMAGE_MAX_EDGE) return null;
    return { type: "image", data: bytes.toString("base64"), mimeType: "image/png" };
  } catch {
    return null;
  }
}

const attached = new WeakMap<object, ImagePart[]>();

/** Marks `result` (the object a handler returns) as carrying these image parts; returns `result` itself. No parts: nothing is marked. */
export function attachImages<T extends object>(result: T, parts: ImagePart[]): T {
  const valid = parts.filter((p) => p && p.type === "image" && typeof p.data === "string" && p.data.length > 0).slice(0, MAX_IMAGE_PARTS);
  if (valid.length > 0) attached.set(result, valid);
  return result;
}

/** The image parts attached to a handler's result, or none. */
export function takeImages(result: unknown): ImagePart[] {
  return result && typeof result === "object" ? (attached.get(result) ?? []) : [];
}
