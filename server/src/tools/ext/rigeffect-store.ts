/**
 * server/src/tools/ext/rigeffect-store.ts
 *
 * Where the custom effects' .ffx presets live.
 *
 * - The build store, <data dir>/rig-effects/<id>/: every preset a build or convert writes, with
 *   the spec beside it (spec.json), one folder per match name. applyPreset needs a file, and a
 *   read of an applied effect can give back the spec it was built from.
 * - The saved effects, by name: `save_as` copies a preset and its spec into
 *   '<project folder>/Chroma/MCP/<project name> effects/' (scope project, the default) or
 *   <data dir>/rig-effects/saved/ (scope global), and `saved: "<name>"` applies it again without a
 *   spec. A saved preset keeps its match name, so every layer it goes on carries the same effect.
 *   Effects saved by earlier versions, in '<project name> chroma effects/' beside the .aep, are
 *   still listed, read and applied, and never written to.
 *
 * Nothing here is ever overwritten: a taken name is refused.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { projectOutputFolder } from "../../project-files.js";
import { dataDirOf, type ToolContext } from "../common.js";
import { normaliseRigEffect, PSEUDO_MATCH_RE, type RigEffect } from "./rigeffect-spec.js";

// ---------- the build store ----------

/** Where the presets this server wrote live: <data dir>/rig-effects. */
export function rigEffectsDir(ctx: ToolContext): string {
  return path.join(dataDirOf(ctx), "rig-effects");
}

/** A match name's 16 random bytes in hex: a folder name that is safe on a case-insensitive disk. */
export function storeId(matchName: string): string | null {
  if (!PSEUDO_MATCH_RE.test(matchName)) return null;
  return Buffer.from(matchName.slice("Pseudo/@@".length), "base64").toString("hex");
}

/** A file name from the effect's name: letters, digits, space, dot, dash and underscore. */
export function presetFileName(effectName: string): string {
  const base = effectName.replace(/[^A-Za-z0-9 ._-]+/g, "_").replace(/^[ .]+|[ .]+$/g, "").slice(0, 60);
  if (!base) return "effect.ffx";
  return `${WINDOWS_DEVICE_RE.test(base) ? `_${base}` : base}.ffx`;
}

/** Names Windows keeps for devices, with or without an extension: CON.ffx is the console, not a file. */
const WINDOWS_DEVICE_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

export interface Stored {
  dir: string;
  ffx: string;
}

/** Writes the preset and its spec into a new folder; never overwrites (the match name is new each time). */
export function storeEffect(ctx: ToolContext, effect: RigEffect, matchName: string, ffx: Buffer, tool: string): Stored {
  const id = storeId(matchName);
  if (!id) throw new Error(`Not a pseudo effect match name: ${matchName}`);
  const dir = path.join(rigEffectsDir(ctx), id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, presetFileName(effect.name));
  fs.writeFileSync(file, ffx, { flag: "wx" });
  const spec = { match_name: matchName, created: new Date().toISOString(), tool, effect };
  fs.writeFileSync(path.join(dir, "spec.json"), `${JSON.stringify(spec, null, 2)}\n`, { flag: "wx" });
  return { dir, ffx: file };
}

/** The spec a stored build was made from, by its match name, or null. */
export function storedSpec(ctx: ToolContext, matchName: string): { match_name: string; created?: string; effect: RigEffect; ffx_path?: string } | null {
  const id = storeId(matchName);
  if (!id) return null;
  const dir = path.join(rigEffectsDir(ctx), id);
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "spec.json"), "utf8")) as { match_name?: string; created?: string; effect?: RigEffect };
    if (raw.match_name !== matchName || !raw.effect) return null;
    const ffx = fs.readdirSync(dir).find((f) => f.toLowerCase().endsWith(".ffx"));
    return { match_name: matchName, created: raw.created, effect: raw.effect, ...(ffx ? { ffx_path: path.join(dir, ffx) } : {}) };
  } catch {
    return null;
  }
}

/** Takes a stored build back when the write never reached After Effects. */
export function unstore(stored: Stored | null): void {
  if (!stored) return;
  try {
    fs.rmSync(stored.dir, { recursive: true, force: true });
  } catch {
    /* a leftover folder in our own data dir is harmless */
  }
}

// ---------- saved effects ----------

/** The project's saved effects: 'Chroma/MCP/<project name> effects', named like the captions and plates folders there. */
export const SAVED_FOLDER_SUFFIX = "effects";
/** Where earlier versions saved them: '<project name> chroma effects' beside the .aep. Read, never written. */
export const LEGACY_SAVED_FOLDER_SUFFIX = "chroma effects";

/** 1-60 characters: letters, digits, space, dot, dash, underscore; starts with a letter or digit, ends without a space or dot. Used as the file name as it is. */
const SAVE_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,58}[A-Za-z0-9_-])?$/;

export const SaveNameSchema = z
  .string()
  .regex(SAVE_NAME_RE, "A saved effect's name is 1-60 letters, digits, spaces, dots, dashes or underscores, starting with a letter or digit.")
  .refine((v) => !WINDOWS_DEVICE_RE.test(v), "That name is reserved by Windows (CON, PRN, AUX, NUL, COM1-9, LPT1-9); pick another.");

export type SaveScope = "project" | "global";

const unsaved = (projectPath: string | undefined): projectPath is undefined => !projectPath || projectPath === "<unsaved>";

/** '<project folder>/Chroma/MCP/<project name> effects', or null for an unsaved project. */
export function projectSavedDir(projectPath: string | undefined): string | null {
  if (unsaved(projectPath)) return null;
  return projectOutputFolder(projectPath, SAVED_FOLDER_SUFFIX).slice(0, -path.sep.length);
}

/** '<project folder>/<project name> chroma effects', where earlier versions saved; null for an unsaved project. */
export function legacyProjectSavedDir(projectPath: string | undefined): string | null {
  if (unsaved(projectPath)) return null;
  const name = path.basename(projectPath, path.extname(projectPath));
  return path.join(path.dirname(projectPath), `${name} ${LEGACY_SAVED_FOLDER_SUFFIX}`);
}

export function globalSavedDir(dataDir: string): string {
  return path.join(dataDir, "rig-effects", "saved");
}

/** The JSON beside a saved preset. `sources` maps each converted control to the old control it came from. */
export interface SavedEffectFile {
  version: 1;
  name: string;
  match_name: string;
  created: string;
  tool: string;
  effect: RigEffect;
  sources?: Array<{ from: string; name: string }>;
}

export interface SavedEntry {
  name: string;
  scope: SaveScope;
  ffx_path: string;
  json_path: string;
  file: SavedEffectFile;
  /** Saved by an earlier version, in the old folder beside the .aep. */
  old_folder?: true;
}

/** The entry of `name` in a folder (case-insensitive, as on Windows), or null. */
function fileIn(dir: string, wanted: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const hit = names.find((f) => f.toLowerCase() === wanted.toLowerCase());
  return hit ? path.join(dir, hit) : null;
}

/** Where saved effects are looked for, in order: the project's folder, its old one, the global one. */
function rootsFor(projectPath: string | undefined, dataDir: string): Array<{ scope: SaveScope; dir: string; old_folder?: true }> {
  const out: Array<{ scope: SaveScope; dir: string; old_folder?: true }> = [];
  const p = projectSavedDir(projectPath);
  if (p) out.push({ scope: "project", dir: p });
  const old = legacyProjectSavedDir(projectPath);
  if (old) out.push({ scope: "project", dir: old, old_folder: true });
  out.push({ scope: "global", dir: globalSavedDir(dataDir) });
  return out;
}

/** Reads one saved effect; a broken one is reported, not thrown. */
function readSaved(dir: string, name: string, scope: SaveScope): SavedEntry | { name: string; scope: SaveScope; error: string } | null {
  const json = fileIn(dir, `${name}.json`);
  const ffx = fileIn(dir, `${name}.ffx`);
  if (!json && !ffx) return null;
  if (!json || !ffx) return { name, scope, error: `Only the ${json ? ".json" : ".ffx"} of "${name}" is in ${dir}; save it again.` };
  try {
    const raw = JSON.parse(fs.readFileSync(json, "utf8")) as Partial<SavedEffectFile>;
    if (typeof raw.match_name !== "string" || !PSEUDO_MATCH_RE.test(raw.match_name) || !raw.effect || typeof raw.effect !== "object") {
      return { name, scope, error: `${json} is not a saved custom effect (no match name or effect).` };
    }
    const norm = normaliseRigEffect(raw.effect as RigEffect);
    if (!norm.ok) return { name, scope, error: `${json} holds an effect with problems: ${norm.problems.slice(0, 3).join(" ")}` };
    const sources = Array.isArray(raw.sources) ? raw.sources.filter((s) => s && typeof s.from === "string" && typeof s.name === "string") : undefined;
    const file: SavedEffectFile = {
      version: 1,
      name: typeof raw.name === "string" ? raw.name : name,
      match_name: raw.match_name,
      created: typeof raw.created === "string" ? raw.created : "",
      tool: typeof raw.tool === "string" ? raw.tool : "",
      effect: norm.effect,
      ...(sources ? { sources } : {}),
    };
    return { name: file.name, scope, ffx_path: ffx, json_path: json, file };
  } catch (err) {
    return { name, scope, error: `${json} can't be read: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** A saved effect by name: the project's first, then the global one. */
export function findSaved(projectPath: string | undefined, dataDir: string, name: string): SavedEntry | { error: string } {
  for (const r of rootsFor(projectPath, dataDir)) {
    const hit = readSaved(r.dir, name, r.scope);
    if (!hit) continue;
    if ("error" in hit) return { error: hit.error };
    return r.old_folder ? { ...hit, old_folder: true } : hit;
  }
  const where = projectSavedDir(projectPath)
    ? "in the project's Chroma/MCP folder, the older folder beside the .aep, or the global folder"
    : "in the global folder (the project is unsaved, so there is no project folder)";
  return { error: `No saved effect named "${name}" ${where}. List them with ae_rig_effect_read { list_saved: true }.` };
}

/** Every saved effect, the project's first; at most `max`. */
export function listSaved(projectPath: string | undefined, dataDir: string, max = 50) {
  const out: Array<{ name: string; scope: SaveScope; controls?: number; converted?: boolean; created?: string; error?: string; old_folder?: true }> = [];
  let total = 0;
  for (const r of rootsFor(projectPath, dataDir)) {
    let names: string[];
    try {
      names = fs.readdirSync(r.dir);
    } catch {
      continue;
    }
    for (const f of names.filter((n) => n.toLowerCase().endsWith(".json")).sort()) {
      const hit = readSaved(r.dir, f.slice(0, -5), r.scope);
      if (!hit) continue;
      total++;
      if (out.length >= max) continue;
      const old = r.old_folder ? { old_folder: true as const } : {};
      if ("error" in hit) out.push({ name: hit.name, scope: r.scope, error: hit.error, ...old });
      else out.push({ name: hit.name, scope: r.scope, controls: countValueControls(hit.file.effect), converted: !!hit.file.sources, created: hit.file.created, ...old });
    }
  }
  return { saved: out, total };
}

export function countValueControls(effect: RigEffect): number {
  let n = 0;
  const walk = (list: RigEffect["controls"]) => {
    for (const c of list) {
      if (c.type === "group") walk(c.controls);
      else if (c.type !== "label") n++;
    }
  };
  walk(effect.controls);
  return n;
}

export interface SaveTarget {
  name: string;
  scope: SaveScope;
  dir: string;
  ffx: string;
  json: string;
}

/**
 * Where `save_as` writes, or why it can't: an unsaved project for scope project, or a name already
 * saved there. At project scope a name taken in the old folder beside the .aep is taken too, so a
 * project never has two saved effects of one name.
 */
export function saveTarget(projectPath: string | undefined, dataDir: string, name: string, scope: SaveScope): SaveTarget | { problem: string } {
  const dir = scope === "project" ? projectSavedDir(projectPath) : globalSavedDir(dataDir);
  if (!dir) return { problem: "The project has not been saved, so it has no Chroma/MCP folder to save the effect in. Save the project, or use save_scope: 'global'." };
  const old = scope === "project" ? legacyProjectSavedDir(projectPath) : null;
  for (const d of old ? [dir, old] : [dir]) {
    if (fileIn(d, `${name}.ffx`) || fileIn(d, `${name}.json`)) {
      return { problem: `A saved effect named "${name}" already exists in ${d}. Pick another name (saved effects are never overwritten).` };
    }
  }
  return { name, scope, dir, ffx: path.join(dir, `${name}.ffx`), json: path.join(dir, `${name}.json`) };
}

/** Writes a saved effect; never over an existing file. The folder is made here, after the write to AE succeeded. */
export function writeSaved(t: SaveTarget, ffx: Buffer, file: SavedEffectFile): void {
  fs.mkdirSync(t.dir, { recursive: true });
  fs.writeFileSync(t.ffx, ffx, { flag: "wx" });
  try {
    fs.writeFileSync(t.json, `${JSON.stringify(file, null, 2)}\n`, { flag: "wx" });
  } catch (err) {
    try {
      fs.rmSync(t.ffx, { force: true });
    } catch {
      /* the .ffx alone is reported as broken by readSaved */
    }
    throw err;
  }
}
