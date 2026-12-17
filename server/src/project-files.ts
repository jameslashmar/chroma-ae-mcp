import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Where the MCP keeps what it writes for a saved project: `<project folder>/Chroma/MCP/`.
 * Chroma's other products (VoxMark, Gulp) keep theirs in the same `Chroma` folder, so the
 * folder the .aep is in gets one folder from Chroma instead of one per tool and feature.
 *
 * Earlier versions put these beside the .aep. Nothing already there is moved: footage the project
 * imported from those folders keeps its path, and the old places are still read:
 * - outputs (backups, checkpoints, plates, captions, collected files) are always written
 *   under Chroma/MCP; listing backups and checkpoints also lists the old folders;
 * - state and folders people put files in (the asset folder, project skills, the brief,
 *   delivery, job and version files) stay where they are while only the old one exists, so
 *   a project's state never splits in two; a project without them gets the new place.
 *
 * Checkpoints are in `Chroma/MCP/chp` since 0.12.0, to keep paths short. 0.10.0 and 0.11.0 wrote
 * them to `Chroma/MCP/checkpoints`, which is read like the old folder beside the .aep.
 */
export const CHROMA_FOLDER = "Chroma";
export const MCP_FOLDER = "MCP";

/**
 * The folders under Chroma/MCP, each with the name it had beside the .aep (`legacy`) and, when it
 * was renamed inside Chroma/MCP, the name it had there before (`earlier`).
 */
export const MCP_SUBFOLDERS: Record<
  "backups" | "checkpoints" | "assets" | "skills" | "collect",
  { readonly name: string; readonly legacy: string; readonly earlier?: string }
> = {
  backups: { name: "backups", legacy: "_mcp_backups" },
  checkpoints: { name: "chp", legacy: "_mcp_checkpoints", earlier: "checkpoints" },
  assets: { name: "assets", legacy: "_assets" },
  skills: { name: "skills", legacy: "ae-skills" },
  collect: { name: "collect", legacy: "_collect" },
};
export type McpSubfolder = keyof typeof MCP_SUBFOLDERS;

/** `Chroma/MCP/<name>`, written with `/` on every platform, for messages and tool descriptions. */
export function mcpRelative(kind?: McpSubfolder): string {
  return kind ? `${CHROMA_FOLDER}/${MCP_FOLDER}/${MCP_SUBFOLDERS[kind].name}` : `${CHROMA_FOLDER}/${MCP_FOLDER}`;
}

const lower = (p: string) => path.basename(p).toLowerCase();

/** The names a backups or checkpoints folder has had under Chroma/MCP (now, then earlier). */
function storeNames(kind: "backups" | "checkpoints"): string[] {
  const { name, earlier } = MCP_SUBFOLDERS[kind];
  return earlier ? [name, earlier] : [name];
}

/** True when `dir` is `.../Chroma/MCP/<backups or checkpoints>`, under its current or earlier name. */
function isMcpStore(dir: string): boolean {
  const leaf = lower(dir);
  if (![...storeNames("backups"), ...storeNames("checkpoints")].includes(leaf)) return false;
  const mcp = path.dirname(dir);
  return lower(mcp) === MCP_FOLDER.toLowerCase() && lower(path.dirname(mcp)) === CHROMA_FOLDER.toLowerCase();
}

/**
 * The folder a project belongs to: the one its .aep is in. A copy opened from the MCP's own
 * backups or checkpoints (new or old place) belongs to the folder they are kept for, so its
 * checkpoints and outputs do not nest inside them.
 */
export function projectHome(projectPath: string): string {
  const dir = path.dirname(projectPath);
  const leaf = lower(dir);
  if (leaf === MCP_SUBFOLDERS.backups.legacy || leaf === MCP_SUBFOLDERS.checkpoints.legacy) return path.dirname(dir);
  if (isMcpStore(dir)) return path.dirname(path.dirname(path.dirname(dir)));
  return dir;
}

/** `<project home>/Chroma/MCP`. */
export function mcpFolder(projectPath: string): string {
  return path.join(projectHome(projectPath), CHROMA_FOLDER, MCP_FOLDER);
}

/** `<project home>/Chroma/MCP/<kind>`. */
export function mcpSubfolder(projectPath: string, kind: McpSubfolder): string {
  return path.join(mcpFolder(projectPath), MCP_SUBFOLDERS[kind].name);
}

/** Where that folder sat beside the .aep before (read, never written to by outputs). */
export function legacySubfolder(projectPath: string, kind: McpSubfolder): string {
  return path.join(projectHome(projectPath), MCP_SUBFOLDERS[kind].legacy);
}

/**
 * Every place earlier versions put that folder, whether or not it exists: under Chroma/MCP by its
 * earlier name (when it was renamed there), then beside the .aep. Read, never written to by outputs.
 */
export function olderSubfolders(projectPath: string, kind: McpSubfolder): string[] {
  const { earlier } = MCP_SUBFOLDERS[kind];
  const out = earlier ? [path.join(mcpFolder(projectPath), earlier)] : [];
  out.push(legacySubfolder(projectPath, kind));
  return out;
}

/** The new folder, then the older ones that exist: what a listing reads. */
export function readableSubfolders(projectPath: string, kind: McpSubfolder): string[] {
  return [mcpSubfolder(projectPath, kind), ...olderSubfolders(projectPath, kind).filter((d) => fs.existsSync(d))];
}

/** For a folder people put files in (assets, skills): the old one while only it exists, else the new one. */
export function subfolderInUse(projectPath: string, kind: McpSubfolder): string {
  const now = mcpSubfolder(projectPath, kind);
  const old = legacySubfolder(projectPath, kind);
  return !fs.existsSync(now) && fs.existsSync(old) ? old : now;
}

/**
 * A project's state file `<project name><suffix>` (".jobs.json"): under Chroma/MCP, or the
 * old one beside the .aep while only that one exists. Writers create the folder.
 */
export function projectStateFile(projectPath: string, suffix: string): string {
  const stem = path.basename(projectPath, path.extname(projectPath));
  const now = path.join(mcpFolder(projectPath), `${stem}${suffix}`);
  const old = path.join(path.dirname(projectPath), `${stem}${suffix}`);
  return !fs.existsSync(now) && fs.existsSync(old) ? old : now;
}

/** A per-project output folder `Chroma/MCP/<project name> <what>/`, with a trailing separator. */
export function projectOutputFolder(projectPath: string, what: string): string {
  const stem = path.basename(projectPath, path.extname(projectPath));
  return path.join(mcpFolder(projectPath), `${stem} ${what}`) + path.sep;
}

/**
 * The MCP's own backups or checkpoints folder a path is inside (new or old place), as it is
 * named in messages, or null. Only the kinds given count.
 */
export function insideMcpStore(p: string, kinds: Array<"backups" | "checkpoints"> = ["backups", "checkpoints"]): string | null {
  const segs = path.normalize(p).split(/[\\/]+/).map((s) => s.toLowerCase());
  for (const kind of kinds) {
    const { legacy } = MCP_SUBFOLDERS[kind];
    if (segs.includes(legacy)) return legacy;
    for (let i = 2; i < segs.length; i++) {
      if (storeNames(kind).includes(segs[i]) && segs[i - 1] === MCP_FOLDER.toLowerCase() && segs[i - 2] === CHROMA_FOLDER.toLowerCase()) {
        return `${CHROMA_FOLDER}/${MCP_FOLDER}/${segs[i]}`;
      }
    }
  }
  return null;
}
