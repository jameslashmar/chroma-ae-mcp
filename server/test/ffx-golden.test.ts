/**
 * The .ffx presets this server writes, pinned byte for byte as SHA-256 hashes: custom effects
 * (rigeffect-ffx.ts) and Cryptomatte selections (cryptomatte-math.ts). Both share one container
 * writer (ffx-writer.ts); a change there that moves a byte of either shows up here. A deliberate
 * format change updates the hashes in the same commit, with a live check in After Effects.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { cryptomatteArb, cryptomatteFfx } from "../src/tools/ext/cryptomatte-math.js";
import { encodeRigEffectFfx } from "../src/tools/ext/rigeffect-ffx.js";
import { normaliseRigEffect, type RigControlInput, type RigEffect } from "../src/tools/ext/rigeffect-spec.js";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function effect(name: string, controls: RigControlInput[]): RigEffect {
  const norm = normaliseRigEffect({ name, controls });
  if (!norm.ok) throw new Error(norm.problems.join(" "));
  return norm.effect;
}

const RIG: Array<{ id: string; mn: string; fx: RigEffect }> = [
  { id: "one slider", mn: "Pseudo/@@AAAAAAAAAAAAAAAAAAAAAA", fx: effect("S", [{ type: "slider", name: "Size" }]) },
  {
    id: "every type, nested groups, a label",
    mn: "Pseudo/@@AbCdEfGhIjKlMnOpQrStUv",
    fx: effect("LiveTest Rig", [
      { type: "slider", name: "Size", default: 40, valid_min: 0, valid_max: 1000, slider_min: 0, slider_max: 200, precision: 1 },
      { type: "slider", name: "Mix", default: 50, valid_min: 0, valid_max: 100, slider_max: 100, precision: 0, percent: true },
      {
        type: "group",
        name: "Shape",
        controls: [
          { type: "slider", name: "Width px", default: 120, slider_max: 500, pixel: true },
          { type: "angle", name: "Spin", default: 30 },
          { type: "label", name: "Corners" },
          {
            type: "group",
            name: "Corner Detail",
            controls: [
              { type: "slider", name: "Corner Count", default: 6, valid_min: 3, valid_max: 12, slider_min: 3, slider_max: 12, precision: 0, hold: true },
              { type: "checkbox", name: "Rounded", default: true, label: "On" },
            ],
          },
        ],
      },
      {
        type: "group",
        name: "Look",
        controls: [
          { type: "color", name: "Tint", default: "#ff8000" },
          { type: "point", name: "Centre", default: [25, 75] },
          { type: "popup", name: "Mode", items: ["Soft", "Hard", "(-", "Custom"], default: 2 },
          { type: "layer", name: "Target", default_self: true },
          { type: "layer", name: "Other" },
          { type: "slider", name: "Seed", default: 7, keyframes: false, precision: 0 },
        ],
      },
    ]),
  },
  {
    id: "popups and labels, odd-length names",
    mn: "Pseudo/@@Zz09+/Zz09+/Zz09+/Zz09+/",
    fx: effect("Odd Name", [
      { type: "label", name: "Top" },
      { type: "popup", name: "Shape", items: ["Circle", "Square", "(-", "Star"], default: 4 },
      { type: "popup", name: "Ease", items: ["In", "Out", "In Out"], default: 1, hold: true },
      { type: "group", name: "Empty Next", controls: [{ type: "label", name: "Only A Label" }, { type: "checkbox", name: "On", default: false, keyframes: false }] },
      { type: "angle", name: "Tilt", default: -45.5, keyframes: false },
      { type: "color", name: "Fill", default: [0.1, 0.2, 0.3] },
    ]),
  },
  {
    id: "forty sliders in four groups",
    mn: "Pseudo/@@0123456789abcdefABCDEF",
    fx: effect(
      "Many",
      [0, 1, 2, 3].map((g) => ({
        type: "group" as const,
        name: `Group ${g}`,
        controls: Array.from({ length: 10 }, (_, i) => ({ type: "slider" as const, name: `S ${g}-${i}`, default: i * 1.5 - g, valid_min: -100, valid_max: 100, slider_min: -10, slider_max: 10, precision: (i % 4) as 0 | 1 | 2 | 3 })),
      }))
    ),
  },
];

const MANIFEST = JSON.stringify({ chair: "3f1e2d4c", table: "0a1b2c3d", "lamp/shade": "deadbeef" });
const CRYPTO: Array<{ id: string; arb: Buffer }> = [
  { id: "empty selection", arb: cryptomatteArb("CryptoObject", "", "{}") },
  { id: "two names", arb: cryptomatteArb("CryptoObject", '"chair", "table"', MANIFEST) },
  { id: "odd-length selection, material layer", arb: cryptomatteArb("CryptoMaterial", '"lamp/shade"', MANIFEST) },
  { id: "two hundred names", arb: cryptomatteArb("CryptoAsset", Array.from({ length: 200 }, (_, i) => `"obj_${i}"`).join(", "), "{}") },
];

describe(".ffx bytes (golden)", () => {
  it("custom effects", () => {
    expect(Object.fromEntries(RIG.map((r) => [r.id, sha(encodeRigEffectFfx(r.fx, r.mn))]))).toMatchInlineSnapshot(`
      {
        "every type, nested groups, a label": "7082ec39385dcbea3005753dee90147ed0e70962432f9f616a62c4c4e4513e97",
        "forty sliders in four groups": "0f18aded1b42fea84690a4f782f4a57ffbf3616542028bcf77ce681b4f52b896",
        "one slider": "fcb76412f3d1f1eca5db5b392d873066542fc2f0df7189887d9e6c5af96127ce",
        "popups and labels, odd-length names": "639f6ccd3eccc9906ddc2fe217fbabfd78ab7c0ea4fb389dc28ee6b80b9b25bc",
      }
    `);
  });

  it("Cryptomatte selections", () => {
    expect(Object.fromEntries(CRYPTO.map((c) => [c.id, sha(cryptomatteFfx(c.arb))]))).toMatchInlineSnapshot(`
      {
        "empty selection": "b42468e9d0b85b5fbbe783c1ec5782ddf90659b14e6ab7f2e47315d2a0d2a9a3",
        "odd-length selection, material layer": "77bbfa9f098cfeb2dad77606a6cd8e3c579d50a7b58d786ec630bf5779d8d78a",
        "two hundred names": "1f1d26cabd607a748dda4c1cc7aa6cbf9c892bdace0be54561430e0891e2b614",
        "two names": "78098a121431acb10e636ea7a558bbe57458d6eabdb0e80830ef4b92e443b779",
      }
    `);
  });
});
