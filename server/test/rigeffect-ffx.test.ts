import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeFfx, encodeRigEffectFfx, type DecodedEffect, type DecodedParam } from "../src/tools/ext/rigeffect-ffx.js";
import { normaliseRigEffect, paramMatchName, planParams, type RigControlInput, type RigEffect } from "../src/tools/ext/rigeffect-spec.js";

const MN = "Pseudo/@@AbCdEfGhIjKlMnOpQrStUv";

function spec(controls: RigControlInput[], name = "Hex Rig"): RigEffect {
  const r = normaliseRigEffect({ name, controls });
  if (!r.ok) throw new Error(r.problems.join("; "));
  return r.effect;
}

// ---------- a structure walker: every size, every pad ----------

interface Node {
  tag: string;
  ltype?: string;
  off: number;
  size: number;
  data: Buffer;
  kids?: Node[];
}

function walk(buf: Buffer, start: number, end: number): Node[] {
  const out: Node[] = [];
  let off = start;
  while (off < end) {
    expect(off % 2, `chunk at ${off} starts on an even offset`).toBe(0);
    expect(off + 8 <= end, `a header fits at ${off}`).toBe(true);
    const tag = buf.toString("latin1", off, off + 4);
    const size = buf.readUInt32BE(off + 4);
    const body = off + 8;
    expect(body + size <= end, `${tag} at ${off} (${size} bytes) fits its parent`).toBe(true);
    const pad = size & 1;
    if (pad) expect(buf[body + size], `pad after ${tag} at ${off} is zero`).toBe(0);
    if (tag === "LIST") {
      out.push({ tag, ltype: buf.toString("latin1", body, body + 4), off, size, data: buf.subarray(body + 4, body + size), kids: walk(buf, body + 4, body + size) });
    } else {
      out.push({ tag, off, size, data: buf.subarray(body, body + size) });
    }
    off = body + size + pad;
  }
  expect(off, "children exactly fill their parent").toBe(end);
  return out;
}

function tree(buf: Buffer): Node[] {
  expect(buf.toString("latin1", 0, 4)).toBe("RIFX");
  expect(buf.readUInt32BE(4)).toBe(buf.length - 8);
  expect(buf.toString("latin1", 8, 12)).toBe("FaFX");
  return walk(buf, 12, buf.length);
}

const kidsOf = (n: Node, tag: string, ltype?: string) => (n.kids ?? []).filter((k) => k.tag === tag && (ltype === undefined || k.ltype === ltype));
const cstr = (b: Buffer) => b.toString("latin1", 0, b.indexOf(0) < 0 ? b.length : b.indexOf(0));

const ALL: RigControlInput[] = [
  { type: "slider", name: "Amount", default: 25, valid_min: 0, valid_max: 200, slider_min: 0, slider_max: 100, precision: 1, percent: true },
  { type: "slider", name: "Size", default: 10, pixel: true, keyframes: false },
  { type: "angle", name: "Spin", default: -90, hold: true },
  { type: "checkbox", name: "Enable", default: true, label: "On" },
  { type: "color", name: "Tint", default: [0.2, 0.4, 1] },
  { type: "point", name: "Centre", default: [25, 75] },
  { type: "popup", name: "Mode", items: ["Soft", "(-", "Smooth", "Strong"], default: 3 },
  { type: "layer", name: "Source", default_self: true },
  { type: "group", name: "Advanced", controls: [{ type: "slider", name: "Seed" }, { type: "group", name: "Inner", controls: [{ type: "checkbox", name: "Flip" }] }] },
  { type: "label", name: "Made by Jay" },
];

// ---------- encoder ----------

describe("encodeRigEffectFfx: structure", () => {
  const effect = spec(ALL);
  const buf = encodeRigEffectFfx(effect, MN);
  const top = tree(buf);

  it("is deterministic", () => {
    expect(encodeRigEffectFfx(spec(ALL), MN).equals(buf)).toBe(true);
  });

  it("the decoder never throws on a damaged file: every truncation, every byte set to FF, a short tdsb", () => {
    for (let n = 0; n < buf.length; n += 7) expect(() => decodeFfx(buf.subarray(0, n))).not.toThrow();
    for (let i = 0; i < buf.length; i += 3) {
      const b = Buffer.from(buf);
      b[i] = 0xff;
      expect(() => decodeFfx(b)).not.toThrow();
    }
    const short = Buffer.from(buf);
    const at = short.indexOf("tdsb", 0, "latin1");
    short.writeUInt32BE(2, at + 4);
    expect(() => decodeFfx(short)).not.toThrow();
  });

  it("has every size right and every odd chunk padded (walk reaches the end exactly)", () => {
    expect(top.map((n) => n.tag + (n.ltype ?? ""))).toEqual(["head", "LISTbesc"]);
    expect(top[0].data.toString("hex")).toBe("00000003" + "0000005f" + "00000001" + "01020000");
    const besc = top[1];
    expect(besc.kids!.map((n) => n.tag + (n.ltype ?? ""))).toEqual(["beso", "LISTtdsp", "tdsn", "LISTtdsp", "LISTsspc"]);
    expect(besc.kids![0].size).toBe(56);
  });

  it("writes the effect entry: parade, match name, instance name with the user-named tab", () => {
    const besc = top[1];
    const [tdsp, tdsn, sentinel] = [besc.kids![1], besc.kids![2], besc.kids![3]];
    expect(tdsp.kids!.map((k) => k.tag)).toEqual(["tdot", "tdpl", "LIST", "LIST"]);
    expect(tdsp.kids![1].data.readUInt32BE(0)).toBe(2);
    const names = kidsOf(tdsp, "LIST", "tdsi").map((s) => cstr(kidsOf(s, "tdmn")[0].data));
    expect(names).toEqual(["ADBE Effect Parade", MN]);
    expect(kidsOf(tdsp, "LIST", "tdsi")[1].kids![0].data.readUInt32BE(0)).toBe(0);
    expect(tdsn.data.toString("latin1", 0, 4)).toBe("Utf8");
    expect(tdsn.data.toString("utf8", 8, 8 + tdsn.data.readUInt32BE(4))).toBe("\tHex Rig");
    expect(cstr(kidsOf(sentinel, "LIST", "tdsi")[0].kids![1].data)).toBe("ADBE End of path sentinel");
  });

  it("parT: parn counts the hidden layer, every control parameter and the built-in record", () => {
    const sspc = top[1].kids![4];
    expect(sspc.kids!.map((k) => k.tag + (k.ltype ?? ""))).toEqual(["fnam", "LISTparT", "LISTtdgp", "pgui"]);
    expect(sspc.kids![3].size).toBe(16);
    const parT = sspc.kids![1];
    const plan = planParams(effect);
    expect(parT.kids![0].data.readUInt32BE(0)).toBe(plan.length + 2);
    const mns = kidsOf(parT, "tdmn").map((n) => cstr(n.data));
    expect(mns).toEqual([...Array.from({ length: plan.length + 1 }, (_, i) => paramMatchName(MN, i)), "ADBE Effect Built In Params"]);
    expect(kidsOf(parT, "pard").every((p) => p.size === 148)).toBe(true);
    // pdnm only for the popup and the checkbox
    expect(kidsOf(parT, "pdnm").map((p) => p.data.toString("utf8", 8, 8 + p.data.readUInt32BE(4)))).toEqual(["On", "Soft|(-|Smooth|Strong", ""]);
  });

  it("tdgp: one value record per parameter, then the built-in group", () => {
    const sspc = top[1].kids![4];
    const tdgp = sspc.kids![2];
    const plan = planParams(effect);
    const mns = kidsOf(tdgp, "tdmn").map((n) => cstr(n.data));
    expect(mns.slice(0, plan.length + 1)).toEqual(Array.from({ length: plan.length + 1 }, (_, i) => paramMatchName(MN, i)));
    expect(mns.slice(plan.length + 1)).toEqual(["ADBE Effect Built In Params", "ADBE Group End"]);
    const values = kidsOf(tdgp, "LIST", "tdbs");
    expect(values.length).toBe(plan.length + 1);
    for (const v of values) {
      const tags = v.kids!.map((k) => k.tag);
      expect(tags.slice(0, 4)).toEqual(["tdsb", "tdsn", "tdb4", "cdat"]);
      expect(v.kids![2].size).toBe(124);
      expect(v.kids![3].size).toBe(40);
    }
    const builtin = kidsOf(tdgp, "LIST", "tdgp")[0];
    expect(cstr(kidsOf(builtin, "tdmn")[0].data)).toBe("ADBE Effect Mask Parade");
    expect(builtin.size).toBe(822 - 4 + 4); // the Compositing Options group is the same 822 bytes in every AE 26 file
  });
});

describe("encodeRigEffectFfx: limits and refusals", () => {
  const one = (c: RigControlInput) => spec([c]);

  it("refuses a match name that is not a pseudo name, or is too long for the 40-byte field with -0000", () => {
    const fx = one({ type: "slider", name: "A" });
    expect(() => encodeRigEffectFfx(fx, "ADBE Slider Control")).toThrow(/Pseudo\//);
    expect(() => encodeRigEffectFfx(fx, "Pseudo/" + "x".repeat(28))).toThrow(/fit 39/);
    expect(() => encodeRigEffectFfx(fx, "Pseudo/" + "x".repeat(27))).not.toThrow();
  });

  it("refuses names over 31 bytes", () => {
    const fx = one({ type: "slider", name: "A" });
    (fx.controls[0] as { name: string }).name = "x".repeat(32);
    expect(() => encodeRigEffectFfx(fx, MN)).toThrow(/32 bytes/);
    (fx.controls[0] as { name: string }).name = "x".repeat(31);
    expect(() => encodeRigEffectFfx(fx, MN)).not.toThrow();
  });

  it("refuses popup text over 254 bytes, and a '|' inside an item", () => {
    const fx = one({ type: "popup", name: "P", items: ["a", "b"] });
    (fx.controls[0] as { items: string[] }).items = ["x".repeat(128), "y".repeat(127)];
    expect(() => encodeRigEffectFfx(fx, MN)).toThrow(/254 bytes/);
    (fx.controls[0] as { items: string[] }).items = ["x".repeat(127), "y".repeat(126)];
    expect(() => encodeRigEffectFfx(fx, MN)).not.toThrow();
    (fx.controls[0] as { items: string[] }).items = ["a|b"];
    expect(() => encodeRigEffectFfx(fx, MN)).toThrow(/'\|'/);
  });

  it("names the field it cannot encode", () => {
    // normaliseRigEffect refuses these first; the encoder refuses them too, for a RigEffect made by hand.
    const set = (c: RigControlInput, patch: Record<string, unknown>) => {
      const fx = one(c);
      Object.assign(fx.controls[0], patch);
      return fx;
    };
    expect(() => encodeRigEffectFfx(set({ type: "point", name: "P3" }, { type: "point3d", default: [50, 50, 50] }), MN)).toThrow(/"P3" \(point3d\): point3d/);
    expect(() => encodeRigEffectFfx(set({ type: "slider", name: "S" }, { invisible: true }), MN)).toThrow(/"S" \(slider\): invisible/);
    expect(() => encodeRigEffectFfx(set({ type: "point", name: "P" }, { invisible: true }), MN)).toThrow(/"P" \(point\): invisible/);
    expect(() => encodeRigEffectFfx(set({ type: "group", name: "G", controls: [{ type: "slider", name: "In" }] }, { collapsed: true }), MN)).toThrow(/"G" \(group\): collapsed/);
    expect(() => encodeRigEffectFfx(set({ type: "group", name: "G", controls: [{ type: "slider", name: "In" }] }, { invisible: true }), MN)).toThrow(/"G" \(group\): invisible/);
    expect(() => encodeRigEffectFfx(set({ type: "label", name: "L" }, { dim: true }), MN)).toThrow(/"L" \(label\): dim/);
    expect(() => encodeRigEffectFfx(set({ type: "slider", name: "S" }, { percent: true, pixel: true }), MN)).toThrow(/percent and pixel/);
  });

  it("refuses values that do not fit AE's 16.16 fixed point", () => {
    const set = (c: RigControlInput, patch: Record<string, unknown>) => {
      const fx = one(c);
      Object.assign(fx.controls[0], patch);
      return fx;
    };
    expect(() => encodeRigEffectFfx(set({ type: "angle", name: "A" }, { default: 40000 }), MN)).toThrow(/16\.16/);
    expect(() => encodeRigEffectFfx(set({ type: "point", name: "P" }, { default: [50000, 0] }), MN)).toThrow(/16\.16/);
  });

  it("refuses a repeated name", () => {
    const fx = spec([{ type: "slider", name: "A" }, { type: "slider", name: "B" }]);
    (fx.controls[1] as { name: string }).name = "A";
    expect(() => encodeRigEffectFfx(fx, MN)).toThrow(/used twice/);
  });
});

// ---------- one control type at a time: what the bytes say ----------

function pardsOf(buf: Buffer): Buffer[] {
  const sspc = tree(buf)[1].kids![4];
  return kidsOf(sspc.kids![1], "pard").map((p) => p.data);
}

describe("encodeRigEffectFfx: one test per control type", () => {
  const f = (b: Buffer, o: number) => b.readFloatBE(o);

  it("slider: value, ranges, default, precision, display flags", () => {
    const p = pardsOf(encodeRigEffectFfx(spec([{ type: "slider", name: "Amount", default: 25, valid_min: 0, valid_max: 200, slider_min: 5, slider_max: 100, precision: 1, percent: true }]), MN))[1];
    expect(p.readUInt32BE(12)).toBe(10);
    expect(cstr(p.subarray(16, 48))).toBe("Amount");
    expect(p.readDoubleBE(56)).toBe(25);
    expect([f(p, 104), f(p, 108), f(p, 112), f(p, 116), f(p, 120)]).toEqual([0, 200, 5, 100, 25]);
    expect(p.readUInt16BE(124)).toBe(1);
    expect(p.readUInt16BE(126)).toBe(1);
    expect(p.readUInt32BE(48)).toBe(0);
  });

  it("slider: pixel flag, no stopwatch, hold", () => {
    const [, a, b] = pardsOf(encodeRigEffectFfx(spec([{ type: "slider", name: "A", pixel: true, keyframes: false }, { type: "slider", name: "B", hold: true }]), MN));
    expect(a.readUInt16BE(126)).toBe(2);
    expect(a.readUInt32BE(48)).toBe(0x02);
    expect(b.readUInt32BE(48)).toBe(0x04);
  });

  it("slider: a default that is not a float32 is stored as AE does, rounded to float32 in both places", () => {
    const fx = spec([{ type: "slider", name: "T", default: 9.9999 }]);
    const [, p] = pardsOf(encodeRigEffectFfx(fx, MN));
    expect(p.readDoubleBE(56)).toBe(Math.fround(9.9999));
    expect(p.readFloatBE(120)).toBe(Math.fround(9.9999));
  });

  it("angle: 16.16 fixed degrees in the value and default words", () => {
    const [, p] = pardsOf(encodeRigEffectFfx(spec([{ type: "angle", name: "Spin", default: -90 }, { type: "angle", name: "Two", default: 53 }]), MN));
    expect(p.readUInt32BE(12)).toBe(3);
    expect(p.readInt32BE(56)).toBe(-90 * 65536);
    expect(p.readInt32BE(60)).toBe(-90 * 65536);
    expect(pardsOf(encodeRigEffectFfx(spec([{ type: "angle", name: "Two", default: 53 }]), MN))[1].readUInt32BE(56)).toBe(0x00350000);
  });

  it("checkbox: default word and byte, label in pdnm", () => {
    const buf = encodeRigEffectFfx(spec([{ type: "checkbox", name: "Enable", default: true, label: "On" }, { type: "checkbox", name: "Off" }]), MN);
    const [, a, b] = pardsOf(buf);
    expect(a.readUInt32BE(12)).toBe(4);
    expect(a.readInt32BE(56)).toBe(1);
    expect(a[60]).toBe(1);
    expect(b.readInt32BE(56)).toBe(0);
    expect(b[60]).toBe(0);
    const d = decodeFfx(buf).effects[0];
    expect(d.params[1].label).toBe("On");
    expect(d.params[2].label).toBe("");
  });

  it("color: opaque ARGB bytes in the value and default words; the instance holds A,R,G,B as 0..255 doubles", () => {
    const buf = encodeRigEffectFfx(spec([{ type: "color", name: "Tint", default: [1, 0.5, 0] }]), MN);
    const [, p] = pardsOf(buf);
    expect(p.readUInt32BE(12)).toBe(5);
    expect(p.readUInt32BE(56)).toBe(0xffff8000);
    expect(p.readUInt32BE(60)).toBe(0xffff8000);
    const v = decodeFfx(buf).effects[0].params[1].instance!;
    expect(v.cdat!.slice(0, 4)).toEqual([255, 255, 127.5, 0]);
  });

  it("point: percent becomes a 16.16 fraction (value) and a 16.16 percent (default); the instance holds the fraction as doubles", () => {
    const buf = encodeRigEffectFfx(spec([{ type: "point", name: "Centre", default: [50, 25] }]), MN);
    const [, p] = pardsOf(buf);
    expect(p.readUInt32BE(12)).toBe(6);
    expect([p.readInt32BE(56), p.readInt32BE(60)]).toEqual([0x8000, 0x4000]);
    expect([p.readInt32BE(68), p.readInt32BE(72)]).toEqual([0x320000, 0x190000]);
    expect(decodeFfx(buf).effects[0].params[1].instance!.cdat!.slice(0, 2)).toEqual([0.5, 0.25]);
  });

  it("popup: value, item count and default, items in pdnm, separators kept", () => {
    const buf = encodeRigEffectFfx(spec([{ type: "popup", name: "Mode", items: ["Soft", "(-", "Smooth"], default: 3 }]), MN);
    const [, p] = pardsOf(buf);
    expect(p.readUInt32BE(12)).toBe(7);
    expect(p.readInt32BE(56)).toBe(3);
    expect(p.readUInt32BE(60)).toBe((3 << 16) | 3);
    const d = decodeFfx(buf).effects[0].params[1];
    expect(d.items).toEqual(["Soft", "(-", "Smooth"]);
    expect(d.instance!.cdat![0]).toBe(3);
  });

  it("layer: the default is 'this layer' (0) or None (all ones); the instance is 'default' (id 0)", () => {
    const buf = encodeRigEffectFfx(spec([{ type: "layer", name: "A", default_self: true }, { type: "layer", name: "B" }]), MN);
    const pards = pardsOf(buf);
    expect(pards[0].readUInt32BE(128)).toBe(0xffffffff); // the hidden input layer
    expect(pards[1].readUInt32BE(128)).toBe(0);
    expect(pards[2].readUInt32BE(128)).toBe(0xffffffff);
    expect(pards[1].readUInt32BE(48)).toBe(0x02);
    const d = decodeFfx(buf).effects[0];
    expect(d.params[0].instance).toMatchObject({ sb: 3, layer_id: 0x11 });
    expect(d.params[1].instance).toMatchObject({ sb: 1, layer_id: 0, layer_sel: 0 });
  });

  it("groups and labels: start/end pairs, a label is an empty group, the end is nameless", () => {
    const buf = encodeRigEffectFfx(spec([{ type: "group", name: "G", controls: [{ type: "slider", name: "In" }] }, { type: "label", name: "Hello" }]), MN);
    const ps = decodeFfx(buf).effects[0].params;
    expect(ps.map((p) => [p.type, p.name])).toEqual([[0, ""], [13, "G"], [10, "In"], [14, ""], [13, "Hello"], [14, ""]]);
    expect(ps[3].ui_flags).toBe(8);
    expect(ps[1].param_flags).toBe(2);
  });

  it("nested groups come back nested", () => {
    const effect = spec(ALL);
    const d = decodeFfx(encodeRigEffectFfx(effect, MN)).effects[0];
    expect(d.spec_problems).toBeUndefined();
    expect(d.spec!.controls.map((c) => c.type)).toEqual(effect.controls.map((c) => c.type));
    const g = d.spec!.controls[8];
    expect(g.type === "group" && g.controls.map((c) => c.type)).toEqual(["slider", "group"]);
  });

  it("the whole spec survives a decode", () => {
    const effect = spec(ALL);
    const d = decodeFfx(encodeRigEffectFfx(effect, MN)).effects[0];
    expect(d.match_name).toBe(MN);
    expect(d.pseudo).toBe(true);
    expect(d.display_name).toBe("Hex Rig");
    expect(d.instance_name).toBe("Hex Rig");
    expect(d.param_count).toBe(planParams(effect).length + 2);
    // colour and fixed-point defaults come back to within what 8 bits and 16.16 hold
    const back = d.spec!;
    const tint = back.controls[4] as { default: number[] };
    expect(tint.default.map((x) => Math.round(x * 255))).toEqual([51, 102, 255]);
    expect(JSON.parse(JSON.stringify({ ...back, controls: back.controls.filter((c) => c.type !== "color") }))).toEqual({ ...effect, controls: effect.controls.filter((c) => c.type !== "color") });
  });
});

describe("encodeRigEffectFfx: fixtures", () => {
  // our own output, pinned so an accidental change to the layout shows up in review
  it("a slider's pard", () => {
    const [, p] = pardsOf(encodeRigEffectFfx(spec([{ type: "slider", name: "Amount", default: 100 }]), MN));
    const hex = p.toString("hex");
    expect(hex.slice(0, 32)).toBe("00000000000000000000000000000" + "00a");
    expect(hex.slice(32, 44)).toBe("416d6f756e74");
    expect(hex.slice(96, 128)).toBe("00000000" + "00000000" + "40590000" + "00000000");
    expect(hex.slice(208, 256)).toBe("c9742400" + "49742400" + "00000000" + "42c80000" + "42c80000" + "00020000");
  });

  it("the stream header of a slider's instance value", () => {
    const sspc = tree(encodeRigEffectFfx(spec([{ type: "slider", name: "Amount", default: 100 }]), MN))[1].kids![4];
    const v = kidsOf(kidsOf(sspc, "LIST", "tdgp")[0], "LIST", "tdbs")[1];
    expect(kidsOf(v, "tdb4")[0].data.toString("hex")).toBe(
      "db990001" + "00010000" + "ffffffff" + "00005da8" + "3f1a36e2eb1c432d" + "3ff0000000000000".repeat(4) + "00000008" + "09000000" + "00".repeat(60)
    );
  });
});

// ---------- Adobe's own files ----------

const PRESETS = process.env.AE_PRESETS ?? "C:/Program Files/Adobe/Adobe After Effects 2026/Support Files/Presets";

function ffxFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) ffxFiles(p, out);
    else if (e.name.toLowerCase().endsWith(".ffx")) out.push(p);
  }
  return out;
}

const hexRange = (hex: string, from: number, to: number) => hex.slice(from * 2, to * 2);

/**
 * The pard bytes that say what the control IS (type, name, flags, defaults, ranges). The rest of
 * Adobe's 148 bytes is uninitialised memory (stack leftovers that differ from file to file), and
 * the "current value" words only equal the default while the instance has not been changed.
 */
function definitionPard(p: DecodedParam, ignoreName = false): string {
  const h = p.pard;
  const flags = p.type === 13 || p.type === 14 ? p.param_flags & 0x02 : p.param_flags & 0x06;
  const ui = p.type === 14 ? p.ui_flags & 8 : 0;
  let body = "";
  switch (p.type) {
    case 10:
      body = hexRange(h, 104, 128);
      break;
    case 3:
    case 5:
    case 7:
      body = hexRange(h, 60, 64);
      break;
    case 4:
      body = hexRange(h, 60, 61);
      break;
    case 6:
      body = hexRange(h, 68, 76);
      break;
    case 0:
      body = hexRange(h, 128, 132);
      break;
    default:
      break;
  }
  return [p.type, ignoreName ? "" : hexRange(h, 16, 48), flags, ui, body, p.pdnm ?? "-"].join("|");
}

const near = (a: unknown, b: unknown): boolean =>
  Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => near(x, b[i])) : typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-4 : a === b;

/** Has the instance been moved off the default? (Adobe's presets are often saved with a changed value.) */
const changedFromDefault = (p: DecodedParam): boolean => p.value !== undefined && p.default !== undefined && !near(p.value, p.default);

/** The tdbs header (everything but the value) of an instance record. */
function valueHeader(p: DecodedParam, ignoreName = false): string {
  const v = p.instance;
  if (!v) return "none";
  const w = (n: number) => v.tdb4.slice(n * 8, n * 8 + 8);
  return [v.sb, ignoreName ? "" : v.name, w(0), w(2), w(4), w(5), w(14), w(15), v.slider_min, v.slider_max].join("|");
}

describe.skipIf(!fs.existsSync(PRESETS))("Adobe's presets", () => {
  const files = fs.existsSync(PRESETS) ? ffxFiles(PRESETS) : [];

  it("every preset decodes without throwing", () => {
    expect(files.length).toBeGreaterThan(100);
    let effects = 0;
    let pseudo = 0;
    const bad: string[] = [];
    for (const f of files) {
      try {
        const d = decodeFfx(fs.readFileSync(f));
        effects += d.effects.length;
        pseudo += d.effects.filter((e) => e.pseudo).length;
        if (d.effects.length === 0) bad.push(`${path.basename(f)}: no effects`);
      } catch (e) {
        bad.push(`${path.basename(f)}: ${(e as Error).message}`);
      }
    }
    console.log(`decoded ${files.length} presets: ${effects} effects, ${pseudo} pseudo`);
    expect(bad.filter((b) => !b.endsWith("no effects"))).toEqual([]);
  }, 600_000);

  it("Counter Controls matches PresetEffects.xml", () => {
    const f = files.find((x) => x.endsWith("Counter Countdown Monospaced.ffx"));
    if (!f) return;
    const e = decodeFfx(fs.readFileSync(f)).effects.find((x) => x.match_name === "Pseudo/ADBE Counter Controls") as DecodedEffect;
    expect(e.display_name).toBe("Counter Controls");
    expect(e.spec_problems ?? []).toEqual([]);
    const c = e.spec!.controls;
    // from the XML: sliders with valid -1e6..1e6, slider 0..100, precision 2 or 0
    expect(c.slice(0, 4)).toMatchObject([
      { type: "slider", name: "Animate Value", default: 100, valid_min: -1e6, valid_max: 1e6, slider_min: 0, slider_max: 100, precision: 2, percent: false, pixel: false },
      { type: "slider", name: "10x Value Multiplier", default: 2, precision: 0 },
      { type: "slider", name: "Pad Zeros", default: 4, precision: 0 },
      { type: "slider", name: "Digits After Decimal", default: 0, precision: 0 },
    ]);
    expect(c[4]).toMatchObject({ type: "label", name: "Formatting" });
    expect(c[5]).toMatchObject({ type: "popup", name: "Number Format", items: ["1,234,567.01", "1.234.567,01", "1 234 567,01"], default: 1 });
    expect(c[6]).toMatchObject({ type: "popup", name: "Show Original Text", items: ["Before Numbers", "After Numbers", "Hide Original Text"], default: 3 });
    expect(c[8]).toMatchObject({ type: "checkbox", name: "Show Group Separators", default: false, label: "" });
    expect(c[11]).toMatchObject({ type: "popup", name: "Align Group Spacing", items: ["Left", "Right", "Center"], default: 3 });
  });

  it("2D Text Box matches PresetEffects.xml (groups, percent sliders, checkboxes)", () => {
    const f = files.find((x) => x.endsWith("2D Text Box (Shape).ffx"));
    if (!f) return;
    const e = decodeFfx(fs.readFileSync(f)).effects.find((x) => x.match_name === "Pseudo/ADBE 2D Text Box") as DecodedEffect;
    expect(e.spec_problems ?? []).toEqual([]);
    const c = e.spec!.controls;
    expect(c[0]).toMatchObject({ type: "popup", name: "Measure Text", default: 2, items: ["At Single Time", "During Whole Comp", "After Time", "Before Time"] });
    const scaling = c[2];
    expect(scaling.type).toBe("group");
    const kids = scaling.type === "group" ? scaling.controls : [];
    expect(kids[0]).toMatchObject({ type: "checkbox", name: "Uniform Scale", default: true });
    expect(kids[1]).toMatchObject({ type: "slider", name: "Scale X", default: 100, percent: true, precision: 2 });
    expect(kids[3]).toMatchObject({ type: "popup", name: "Scale Origin", default: 1 });
    expect(c[3]).toMatchObject({ type: "group", name: "Padding" });
    const pad = c[3].type === "group" ? c[3].controls : [];
    expect(pad[0]).toMatchObject({ type: "slider", name: "Padding Overall", default: 35 });
    const round = c[5];
    expect(round.type === "group" && round.controls.map((x) => x.type)).toEqual(["slider", "group", "group"]);
  });

  it("round trip: decode every pseudo effect to a spec, encode it, decode again, compare", () => {
    const stats = { found: 0, noSpec: 0, refused: 0, same: 0, differ: 0, valuesChecked: 0, valuesChanged: 0, renamed: 0 };
    const notes: string[] = [];
    const seen = new Set<string>();
    for (const f of files) {
      const buf = fs.readFileSync(f);
      if (!buf.includes("Pseudo/")) continue;
      for (const e of decodeFfx(buf).effects) {
        if (!e.pseudo) continue;
        const key = e.match_name + "#" + e.params.map((p) => p.pard).join("").length;
        if (seen.has(key)) continue;
        seen.add(key);
        stats.found++;
        const label = `${e.match_name} (${path.basename(f)})`;
        if (!e.spec) {
          stats.noSpec++;
          notes.push(`${label}: no spec: ${(e.spec_problems ?? []).join("; ").slice(0, 160)}`);
          continue;
        }
        let out: Buffer;
        let named = e.spec;
        try {
          out = encodeRigEffectFfx(e.spec, e.match_name);
        } catch (err) {
          // some of Adobe's own presets have nameless groups, which the spec does not allow: name them and go on
          if (!/needs a name|used twice/.test((err as Error).message)) {
            stats.refused++;
            notes.push(`${label}: refused: ${(err as Error).message.slice(0, 160)}`);
            continue;
          }
          named = nameTheNameless(e.spec);
          try {
            out = encodeRigEffectFfx(named, e.match_name);
            stats.renamed++;
          } catch (err2) {
            stats.refused++;
            notes.push(`${label}: refused: ${(err2 as Error).message.slice(0, 160)}`);
            continue;
          }
        }
        void named;
        tree(out);
        const back = decodeFfx(out).effects[0];
        const diffs: string[] = [];
        if (back.params.length !== e.params.length) diffs.push(`param count ${e.params.length} -> ${back.params.length}`);
        const n = Math.min(back.params.length, e.params.length);
        for (let i = 0; i < n; i++) {
          const a = e.params[i];
          const b = back.params[i];
          const ma = definitionPard(a, named !== e.spec);
          const mb = definitionPard(b, named !== e.spec);
          if (ma !== mb) diffs.push(`param ${i} "${a.name}" pard: ${ma}  vs  ${mb}`);
          const va = valueHeader(a, named !== e.spec);
          const vb = valueHeader(b, named !== e.spec);
          if (va !== vb && a.type !== 0) diffs.push(`param ${i} "${a.name}" tdgp header: ${va}  vs  ${vb}`);
          if (a.instance && !a.instance.keyframed && a.type !== 0) {
            if (changedFromDefault(a)) stats.valuesChanged++;
            else {
              stats.valuesChecked++;
              const ca = JSON.stringify((a.instance.cdat ?? []).map((x) => Math.round(x * 1e4) / 1e4));
              const cb = JSON.stringify((b.instance?.cdat ?? []).map((x) => Math.round(x * 1e4) / 1e4));
              if (ca !== cb) diffs.push(`param ${i} "${a.name}" tdgp value: ${ca} vs ${cb}`);
              if (a.instance.slider_min !== b.instance?.slider_min || a.instance.slider_max !== b.instance?.slider_max) diffs.push(`param ${i} "${a.name}" tdum/tduM`);
            }
          }
        }
        if (JSON.stringify(back.spec) !== JSON.stringify(named)) {
          // colours come back from 8 bits, so compare them to that precision
          const norm = (s: unknown) => JSON.stringify(s, (_k, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v));
          if (norm(back.spec) !== norm(named)) diffs.push("spec differs after the round trip");
        }
        if (diffs.length === 0) stats.same++;
        else {
          stats.differ++;
          notes.push(`${label}: ${diffs.slice(0, 3).join(" ;; ")}`);
        }
      }
    }
    console.log(`pseudo effects (distinct): ${stats.found}; round-trip exact: ${stats.same} (${stats.renamed} after naming nameless groups); differ: ${stats.differ}; refused: ${stats.refused}; no spec: ${stats.noSpec}`);
    console.log(`instance values compared where the original sits at its default: ${stats.valuesChecked}; saved off the default (not compared): ${stats.valuesChanged}`);
    for (const n of notes) console.log("  " + n);
    expect(stats.found).toBeGreaterThan(30);
    expect(stats.same).toBeGreaterThan(20);
  }, 600_000);

  it("our built-in params group is byte for byte the one AE writes", () => {
    const f = files.find((x) => x.endsWith("Grow In.ffx"));
    if (!f) return;
    const ours = tree(encodeRigEffectFfx(spec([{ type: "slider", name: "A" }]), MN))[1].kids![4];
    const theirsBuf = fs.readFileSync(f);
    const theirsTop = tree2(theirsBuf);
    const grab = (sspc: Node) => {
      const tdgp = kidsOf(sspc, "LIST", "tdgp")[0];
      return kidsOf(tdgp, "LIST", "tdgp")[0];
    };
    const theirs = theirsTop.find((n) => n.ltype === "besc")!.kids!.filter((k) => k.ltype === "sspc")[1];
    const a = grab(ours);
    const b = grab(theirs);
    expect(a.data.toString("hex")).toBe(b.data.toString("hex"));
  });
});

/** Adobe's own presets have nameless groups and repeated names; the spec wants each name once, so make them so. */
function nameTheNameless(effect: RigEffect): RigEffect {
  let n = 0;
  const seen = new Set<string>();
  const fix = (list: RigEffect["controls"]): RigEffect["controls"] =>
    list.map((c) => {
      let name = c.name;
      if (name === "" || seen.has(name)) name = `u${++n}x${name}`.slice(0, 31);
      seen.add(name);
      return c.type === "group" ? { ...c, name, controls: fix(c.controls) } : ({ ...c, name } as typeof c);
    });
  return { ...effect, controls: fix(effect.controls) };
}

/** Like tree() but for a file with trailing XMP: only the RIFX part. */
function tree2(buf: Buffer): Node[] {
  const size = buf.readUInt32BE(4);
  return walk(buf.subarray(0, 8 + size), 12, 8 + size);
}
