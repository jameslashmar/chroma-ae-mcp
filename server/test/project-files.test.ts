import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  insideMcpStore,
  legacySubfolder,
  mcpFolder,
  olderSubfolders,
  mcpRelative,
  mcpSubfolder,
  projectHome,
  projectOutputFolder,
  projectStateFile,
  readableSubfolders,
  subfolderInUse,
} from "../src/project-files.js";
import { checkpointDirFor } from "../src/tools/mutate.js";
import { ALL_TOOLS } from "../src/tools/registry.js";
import { zodToJsonSchema } from "../src/schema.js";

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-pfiles-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("project files: everything the MCP writes for a project goes in <project folder>/Chroma/MCP", () => {
  const job = path.join("D:", "jobs", "spot");
  const aep = path.join(job, "Spot.aep");

  it("names the folders under Chroma/MCP, with / in messages on every platform", () => {
    expect(mcpFolder(aep)).toBe(path.join(job, "Chroma", "MCP"));
    expect(mcpSubfolder(aep, "backups")).toBe(path.join(job, "Chroma", "MCP", "backups"));
    // Short, to keep paths short: 0.10.0 and 0.11.0 called it checkpoints.
    expect(mcpSubfolder(aep, "checkpoints")).toBe(path.join(job, "Chroma", "MCP", "chp"));
    expect(mcpRelative("checkpoints")).toBe("Chroma/MCP/chp");
    expect(legacySubfolder(aep, "checkpoints")).toBe(path.join(job, "_mcp_checkpoints"));
    expect(olderSubfolders(aep, "checkpoints")).toEqual([path.join(job, "Chroma", "MCP", "checkpoints"), path.join(job, "_mcp_checkpoints")]);
    expect(olderSubfolders(aep, "backups")).toEqual([path.join(job, "_mcp_backups")]);
    expect(legacySubfolder(aep, "assets")).toBe(path.join(job, "_assets"));
    expect(legacySubfolder(aep, "skills")).toBe(path.join(job, "ae-skills"));
    expect(projectOutputFolder(aep, "plates")).toBe(path.join(job, "Chroma", "MCP", "Spot plates") + path.sep);
    expect(mcpRelative("backups")).toBe("Chroma/MCP/backups");
    expect(mcpRelative()).toBe("Chroma/MCP");
  });

  it("a project open from its own backups or checkpoints, new or old place, belongs to the folder they are kept for", () => {
    for (const inside of [
      path.join(job, "Chroma", "MCP", "chp"),
      path.join(job, "Chroma", "MCP", "checkpoints"),
      path.join(job, "chroma", "mcp", "Backups"),
      path.join(job, "_mcp_checkpoints"),
      path.join(job, "_MCP_Backups"),
    ]) {
      const copy = path.join(inside, "Spot_20261202-101500_auto-ae_set_property.aep");
      expect(projectHome(copy)).toBe(job);
      // So its checkpoints go to the same folder instead of nesting inside it.
      expect(checkpointDirFor(copy)).toBe(path.join(job, "Chroma", "MCP", "chp"));
    }
    // A folder that only happens to be called backups is the project's own folder.
    expect(projectHome(path.join(job, "backups", "Spot.aep"))).toBe(path.join(job, "backups"));
    expect(projectHome(path.join(job, "MCP", "backups", "Spot.aep"))).toBe(path.join(job, "MCP", "backups"));
    expect(projectHome(aep)).toBe(job);
  });

  it("listings read the new folder, and the older ones when they are there", () => {
    const dir = tmp();
    const p = path.join(dir, "Spot.aep");
    const now = path.join(dir, "Chroma", "MCP", "chp");
    const earlier = path.join(dir, "Chroma", "MCP", "checkpoints");
    const old = path.join(dir, "_mcp_checkpoints");
    expect(readableSubfolders(p, "checkpoints")).toEqual([now]);
    fs.mkdirSync(old);
    expect(readableSubfolders(p, "checkpoints")).toEqual([now, old]);
    fs.mkdirSync(earlier, { recursive: true });
    expect(readableSubfolders(p, "checkpoints")).toEqual([now, earlier, old]);
  });

  it("a folder people put files in stays the old one while only that exists", () => {
    const dir = tmp();
    const p = path.join(dir, "Spot.aep");
    expect(subfolderInUse(p, "assets")).toBe(path.join(dir, "Chroma", "MCP", "assets"));
    fs.mkdirSync(path.join(dir, "_assets"));
    expect(subfolderInUse(p, "assets")).toBe(path.join(dir, "_assets"));
    fs.mkdirSync(path.join(dir, "Chroma", "MCP", "assets"), { recursive: true });
    expect(subfolderInUse(p, "assets")).toBe(path.join(dir, "Chroma", "MCP", "assets"));
  });

  it("a state file stays the old one beside the .aep while only that exists, so a project's state never splits", () => {
    const dir = tmp();
    const p = path.join(dir, "Spot.aep");
    expect(projectStateFile(p, ".jobs.json")).toBe(path.join(dir, "Chroma", "MCP", "Spot.jobs.json"));
    fs.writeFileSync(path.join(dir, "Spot.jobs.json"), "{}");
    expect(projectStateFile(p, ".jobs.json")).toBe(path.join(dir, "Spot.jobs.json"));
    fs.mkdirSync(path.join(dir, "Chroma", "MCP"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Chroma", "MCP", "Spot.jobs.json"), "{}");
    expect(projectStateFile(p, ".jobs.json")).toBe(path.join(dir, "Chroma", "MCP", "Spot.jobs.json"));
  });

  it("knows the MCP's own backups and checkpoints, in either place and any case", () => {
    expect(insideMcpStore("D:/jobs/spot/_mcp_backups/a.aep")).toBe("_mcp_backups");
    expect(insideMcpStore("D:\\jobs\\spot\\_MCP_Checkpoints\\a.aep")).toBe("_mcp_checkpoints");
    expect(insideMcpStore("/jobs/spot/Chroma/MCP/backups/a.aep")).toBe("Chroma/MCP/backups");
    expect(insideMcpStore("D:\\jobs\\spot\\chroma\\mcp\\checkpoints\\deep\\a.mov")).toBe("Chroma/MCP/checkpoints");
    expect(insideMcpStore("/jobs/spot/Chroma/MCP/chp/a.aep")).toBe("Chroma/MCP/chp");
    expect(insideMcpStore("D:\\jobs\\spot\\Chroma\\MCP\\CHP\\a.aep", ["checkpoints"])).toBe("Chroma/MCP/chp");
    expect(insideMcpStore("/jobs/spot/Chroma/MCP/chp/a.aep", ["backups"])).toBeNull();
    expect(insideMcpStore("/jobs/spot/Chroma/MCP/checkpoints/a.aep", ["backups"])).toBeNull();
    expect(insideMcpStore("/jobs/spot/Chroma/MCP/Spot plates/a.png")).toBeNull();
    expect(insideMcpStore("/jobs/spot/MCP/backups/a.aep")).toBeNull();
    expect(insideMcpStore("/jobs/spot/backups/a.aep")).toBeNull();
  });

  it("the tools that keep a project's state file tell the agent it is in Chroma/MCP, not next to the .aep", () => {
    // What the agent reads: the description and the input schema's field descriptions.
    const text = (name: string) => {
      const t = ALL_TOOLS.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      return `${t!.description} ${JSON.stringify(zodToJsonSchema(t!.schema))}`;
    };
    for (const name of ["ae_brief", "ae_deliver_recipe", "ae_deliver_status", "ae_version_footage"]) expect(text(name), name).toContain(mcpRelative());
    for (const name of ["ae_brief", "ae_deliver_recipe", "ae_deliver_step", "ae_deliver_status", "ae_version_footage", "ae_multi_comp_apply"]) {
      expect(text(name), name).not.toMatch(/(next to|beside) the (right )?\.aep/);
    }
  });
});
