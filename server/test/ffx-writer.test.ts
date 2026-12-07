import { describe, expect, it } from "vitest";
import { BESO, chunk, effectPath, list, oneEffectPreset, pathSentinel, TDMN_SIZE, tdmn, u32, utf8Text } from "../src/tools/ext/ffx-writer.js";

describe("ffx-writer", () => {
  it("pads an odd chunk after its data and leaves the pad out of the size", () => {
    const c = chunk("abcd", Buffer.from([1, 2, 3]));
    expect(c.toString("latin1", 0, 4)).toBe("abcd");
    expect(c.readUInt32BE(4)).toBe(3);
    expect(c).toHaveLength(8 + 4);
    expect(c[11]).toBe(0);
    expect(chunk("abcd", Buffer.alloc(2))).toHaveLength(10);
  });

  it("counts a LIST's type and padded children in its size", () => {
    const l = list("tdsp", [chunk("tdot", u32(1)), chunk("x123", Buffer.alloc(1))]);
    expect(l.toString("latin1", 0, 4)).toBe("LIST");
    expect(l.readUInt32BE(4)).toBe(4 + 12 + 10);
    expect(l.toString("latin1", 8, 12)).toBe("tdsp");
  });

  it("writes text as Utf8, a byte count and the bytes, unpadded", () => {
    const t = utf8Text("Café");
    expect(t.toString("latin1", 0, 4)).toBe("Utf8");
    expect(t.readUInt32BE(4)).toBe(5);
    expect(t).toHaveLength(13);
  });

  it("puts a match name in its 40-byte field and refuses one that leaves no NUL", () => {
    const m = tdmn("ADBE Effect Parade");
    expect(m.readUInt32BE(4)).toBe(TDMN_SIZE);
    expect(m.toString("latin1", 8, 8 + 18)).toBe("ADBE Effect Parade");
    expect(m[8 + 18]).toBe(0);
    expect(tdmn("x".repeat(39))).toHaveLength(8 + TDMN_SIZE);
    expect(() => tdmn("x".repeat(40))).toThrow(/holds 39/);
  });

  it("wraps one effect in RIFX FaFX: head, then besc with beso, the path, the name, the sentinel and the sspc", () => {
    const head = Buffer.alloc(16, 7);
    const tdsn = chunk("tdsn", utf8Text("Fx"));
    const sspc = list("sspc", [chunk("fnam", utf8Text("Fx"))]);
    const ffx = oneEffectPreset({ head, matchName: "Pseudo/@@AAAAAAAAAAAAAAAAAAAAAA", tdsn, sspc });
    expect(ffx.toString("latin1", 0, 4)).toBe("RIFX");
    expect(ffx.readUInt32BE(4)).toBe(ffx.length - 8);
    expect(ffx.toString("latin1", 8, 12)).toBe("FaFX");
    expect(ffx.subarray(12, 12 + 24)).toEqual(chunk("head", head));
    const besc = list("besc", [chunk("beso", BESO), effectPath("Pseudo/@@AAAAAAAAAAAAAAAAAAAAAA"), tdsn, pathSentinel(), sspc]);
    expect(ffx.subarray(36)).toEqual(besc);
  });
});
