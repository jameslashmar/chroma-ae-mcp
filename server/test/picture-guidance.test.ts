/** The guidance lines about Content-Aware Fill, looking at a range, and a failed picture check. */
import { describe, expect, it } from "vitest";
import { coreInstructions } from "../src/toolsets.js";
import { ALL_TOOLS } from "../src/tools/registry.js";

const description = (name: string) => ALL_TOOLS.find((t) => t.name === name)!.description;

describe("picture guidance", () => {
  it("says the fills are Content-Aware Fill, not Generative Fill", () => {
    expect(description("ae_photoshop_fill")).toContain("This runs Content-Aware Fill, not Generative Fill. There is no generative fill in this server.");
    expect(description("ae_inpaint_plate")).toMatch(/not Generative Fill: there is no generative fill in this server/);
  });

  it("points a time range at ae_contact_sheet or ae_motion_review, in the descriptions and the instructions", () => {
    const line = "For a time range use ae_contact_sheet or ae_motion_review, not many ae_snapshot_frame calls.";
    expect(description("ae_snapshot_frame")).toContain(line);
    expect(coreInstructions()).toContain(line);
    expect(description("ae_contact_sheet")).toMatch(/time range in one call/);
    expect(description("ae_motion_review")).toContain("To look at a time range, use this or ae_contact_sheet");
  });

  it("tells the agent to stop and tell the user on a failed or unverified picture", () => {
    expect(coreInstructions()).toContain("If a result says `not_verified`, `picture_check_failed` or `needs_fix`, tell the user and stop. Do not paper it over with ae_run_jsx.");
  });
});
