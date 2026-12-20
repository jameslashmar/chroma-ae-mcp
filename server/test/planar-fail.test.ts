import { describe, expect, it } from "vitest";
import { fail, PlanarError } from "../src/tools/ext/planar.js";

describe("fail (PlanarError as a tool result)", () => {
  it("marks a refusal with no temporary copy as not_applied", () => {
    const r = fail(new PlanarError("refused", "x"));
    expect(r.ok).toBe(false);
    expect(r.error).toBe("refused");
    expect(r.outcome).toBe("not_applied");
    expect(r.temp_comp).toBeUndefined();
  });

  it("does not claim not_applied when a temporary copy was made and removed", () => {
    const err = Object.assign(new PlanarError("refused", "x"), { plateTemp: { copy_id: 12, removed: true } });
    const r = fail(err);
    expect(r.outcome).not.toBe("not_applied");
    expect(r.temp_comp?.copy_removed).toBe(true);
    expect(r.temp_comp).not.toHaveProperty("error");
    expect(r.message).toContain("12");
  });

  it("names the left-behind comp and its _chroma_plate_ prefix when removal failed", () => {
    const err = Object.assign(new PlanarError("refused", "x"), { plateTemp: { copy_id: 12, removed: false, error: "boom" } });
    const r = fail(err);
    expect(r.outcome).not.toBe("not_applied");
    expect(r.temp_comp).toEqual({ copy_removed: false, error: "boom" });
    expect(r.message).toContain("comp 12");
    expect(r.message).toContain("_chroma_plate_");
  });
});
