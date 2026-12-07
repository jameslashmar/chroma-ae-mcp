import { describe, expect, it } from "vitest";
import { FakeProject, GUARD, loadHost } from "./support/fake-ae.js";

describe("cryptomatteApply (effects.jsx under node:vm)", () => {
  const scene = () => {
    const project = new FakeProject();
    const comp: any = project.addComp("Main", 64, 36, 4);
    const plate: any = comp.layers.addSolid([0, 0, 0], "Plate", 64, 36, 1, 4);
    const g: any = plate.property("ADBE Effect Parade");
    return { project, comp, plate, g };
  };
  const args = (comp: any, plate: any) => ({ comp_id: comp.id, layer: { id: plate.id }, ffx_path: "C:/x/crypto.ffx", output: 4, expect: GUARD });

  it("removes a solid applyPreset made when the preset then fails, and restores the user's layer selection", () => {
    const { project, comp, plate } = scene();
    const other: any = comp.layers.addSolid([1, 1, 1], "Other", 64, 36, 1, 4);
    other.selected = true;
    const { A, G } = loadHost(project, ["effects.jsx"]);
    G.File = class {
      exists = true;
      constructor(public p: string) {}
    };
    // The preset makes a solid of its own and adds no Cryptomatte effect.
    plate.applyPreset = () => {
      comp.layers.addSolid([0.5, 0.5, 0.5], "Preset solid", 64, 36, 1, 4);
    };
    expect(() => A.cryptomatteApply(args(comp, plate))).toThrow(/did not add one Cryptomatte effect/);
    expect(comp.numLayers).toBe(2);
    expect(comp.layer(1).name === "Preset solid" || comp.layer(2).name === "Preset solid").toBe(false);
    expect(other.selected).toBe(true);
  });

  it("removes it when applyPreset itself throws after making a solid", () => {
    const { project, comp, plate } = scene();
    const { A, G } = loadHost(project, ["effects.jsx"]);
    G.File = class {
      exists = true;
      constructor(public p: string) {}
    };
    plate.applyPreset = () => {
      comp.layers.addSolid([0.5, 0.5, 0.5], "Preset solid", 64, 36, 1, 4);
      throw new Error("preset boom");
    };
    expect(() => A.cryptomatteApply(args(comp, plate))).toThrow(/preset boom/);
    expect(comp.numLayers).toBe(1);
  });
});
