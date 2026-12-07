import { describe, expect, it } from "vitest";
// @ts-expect-error a plain .mjs helper of the live smoke test
import { writePsd } from "../../qa/psd-writer.mjs";

/** Walks the file by its own length fields, as a reader must: returns what it finds, throws on an inconsistency. */
function parse(buf: Buffer) {
  let o = 0;
  const sig = buf.toString("latin1", 0, 4);
  const version = buf.readUInt16BE(4);
  const channels = buf.readUInt16BE(12);
  const height = buf.readUInt32BE(14);
  const width = buf.readUInt32BE(18);
  const depth = buf.readUInt16BE(22);
  const mode = buf.readUInt16BE(24);
  o = 26;
  const cmLen = buf.readUInt32BE(o);
  o += 4 + cmLen;
  const irLen = buf.readUInt32BE(o);
  o += 4 + irLen;
  const lmLen = buf.readUInt32BE(o);
  o += 4;
  const lmEnd = o + lmLen;
  const liLen = buf.readUInt32BE(o);
  o += 4;
  const liEnd = o + liLen;
  const count = buf.readInt16BE(o);
  o += 2;
  const recs: Array<{ name: string; rect: number[]; chans: Array<{ id: number; len: number }> }> = [];
  for (let i = 0; i < Math.abs(count); i++) {
    const rect = [buf.readInt32BE(o), buf.readInt32BE(o + 4), buf.readInt32BE(o + 8), buf.readInt32BE(o + 12)];
    const n = buf.readUInt16BE(o + 16);
    o += 18;
    const chans = [];
    for (let c = 0; c < n; c++) {
      chans.push({ id: buf.readInt16BE(o), len: buf.readUInt32BE(o + 2) });
      o += 6;
    }
    expect(buf.toString("latin1", o, o + 4)).toBe("8BIM");
    expect(buf.toString("latin1", o + 4, o + 8)).toBe("norm");
    o += 12;
    const extraLen = buf.readUInt32BE(o);
    o += 4;
    const extraEnd = o + extraLen;
    expect(buf.readUInt32BE(o)).toBe(0); // layer mask data
    expect(buf.readUInt32BE(o + 4)).toBe(0); // blending ranges
    const nameLen = buf.readUInt8(o + 8);
    const name = buf.toString("latin1", o + 9, o + 9 + nameLen);
    expect((extraEnd - (o + 8)) % 4).toBe(0); // the name's Pascal string is padded to 4
    o = extraEnd;
    recs.push({ name, rect, chans });
  }
  // channel image data: each channel is its compression word and w * h bytes
  for (const r of recs) {
    for (const c of r.chans) {
      expect(buf.readUInt16BE(o)).toBe(0);
      expect(c.len).toBe(2 + (r.rect[2] - r.rect[0]) * (r.rect[3] - r.rect[1]));
      o += c.len;
    }
  }
  const padded = o % 2 === 1 ? o + 1 : o;
  expect(padded).toBe(liEnd);
  o = liEnd;
  expect(buf.readUInt32BE(o)).toBe(0); // global layer mask info
  o += 4;
  expect(o).toBe(lmEnd);
  expect(buf.readUInt16BE(o)).toBe(0); // merged image: raw
  o += 2;
  o += width * height * channels;
  return { sig, version, channels, width, height, depth, mode, count, recs, end: o, size: buf.length, liLen };
}

describe("qa/psd-writer.mjs", () => {
  it("writes a PSD whose sections add up to the file, with the layers' names and sizes", () => {
    const buf: Buffer = writePsd({ width: 5, height: 3, layers: [{ name: "Smoke Base", rgb: [200, 0, 0] }, { name: "Smoke Mid", rgb: [0, 200, 0] }, { name: "Smoke Top", rgb: [0, 0, 200] }] });
    const p = parse(buf);
    expect(p).toMatchObject({ sig: "8BPS", version: 1, channels: 3, width: 5, height: 3, depth: 8, mode: 3, count: 3 });
    expect(p.recs.map((r) => r.name)).toEqual(["Smoke Base", "Smoke Mid", "Smoke Top"]);
    expect(p.recs.every((r) => r.rect.join() === "0,0,3,5" && r.chans.map((c) => c.id).join() === "-1,0,1,2")).toBe(true);
    expect(p.end).toBe(p.size);
    expect(p.liLen % 2).toBe(0);
  });
  it("pads odd-sized layer info and names of every length to even and multiple-of-4 sizes", () => {
    for (const [w, h, name] of [[1, 1, "a"], [3, 3, "abc"], [2, 5, "abcd"], [7, 1, "layer 12345"]] as const) {
      const p = parse(writePsd({ width: w, height: h, layers: [{ name, rgb: [1, 2, 3] }] }));
      expect(p.recs[0].name).toBe(name);
      expect(p.end).toBe(p.size);
      expect(p.liLen % 2).toBe(0);
    }
  });
});
