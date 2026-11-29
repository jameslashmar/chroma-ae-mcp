/**
 * Product discovery: finds the Chroma products installed next to chroma-ae in After Effects
 * (CEP extensions that ship `mcp/actions.json`) and reads their actions and skills.
 *
 * Reads files with Node `fs`; runs in the panel's Node, never in the browser. Every function
 * here is total: an unreadable folder, a bad manifest or a throwing bridge becomes a note or a
 * rejection record in the returned Discovery, never an exception.
 *
 * Layout of a product, inside its CEP bundle folder (the one holding CSXS/manifest.xml):
 *   mcp/actions.json
 *   mcp/skills/<dir>/SKILL.md   (+ any .md files below it)
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type { CepBridge, CepExtensionInfo } from "../tools/common.js";
import { MCP_SKILLS } from "../guidance/content.generated.js";
import { parseFrontmatter, validateSkillFrontmatter } from "../guidance/skill-frontmatter.js";
import {
  compareVersions,
  MANIFEST_MAX_BYTES,
  parseManifestText,
  skillNameFitsProduct,
  skillPrefixOf,
  type ProductAction,
  type ProductManifest,
} from "./manifest.js";

export const SKILL_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const SKILL_MAX_FILES = 512;
export const SKILL_MAX_BYTES = 16 * 1024 * 1024;
export const ALL_SKILLS_MAX_BYTES = 32 * 1024 * 1024;
/** At most this many skills from one product, so one product cannot take every slot in name order. */
export const PRODUCT_MAX_SKILLS = 25;
/** At most this many bytes of skill text from one product. */
export const PRODUCT_MAX_BYTES = 8 * 1024 * 1024;
export const SKILL_MAX_DEPTH = 8;
/** The most skills a server may offer (built-ins included). */
export const SERVER_MAX_SKILLS = 100;
/** Skill folders looked at per product (a hostile product must not make discovery read thousands of SKILL.md files). */
export const SKILL_DIRS_MAX = SERVER_MAX_SKILLS;
/** Directory entries looked at while listing one skill's files. */
export const SKILL_WALK_MAX_ENTRIES = 4 * SKILL_MAX_FILES;
const PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface DiscoveredSkillFile {
  /** Relative to the skill dir, `/` separators. */
  path: string;
  /** UTF-8 text as served: no BOM, LF endings. */
  text: string;
  /** Lowercase hex sha256 of the UTF-8 bytes of `text`. */
  sha256: string;
  /** UTF-8 bytes of `text`. */
  size: number;
  mimeType: string;
}

export interface DiscoveredSkill {
  name: string;
  product: string;
  dir: string;
  /** skill://<name>/SKILL.md */
  uri: string;
  frontmatter: { name: string; description: string; [k: string]: unknown };
  /** SKILL.md first, then the others sorted by path. */
  files: DiscoveredSkillFile[];
}

export interface DiscoveredProduct {
  product: string;
  name: string;
  version: string;
  panel_extension_id: string;
  /** Every installed extension id that lives in this bundle folder. */
  extension_ids: string[];
  base_path: string;
  manifest_path: string;
  actions: ProductAction[];
  skills: DiscoveredSkill[];
  warnings: string[];
  shadowed: Array<{ version: string; base_path: string; extension_ids: string[] }>;
}

export interface RejectedManifest {
  base_path: string;
  manifest_path: string;
  extension_ids: string[];
  product?: string;
  version?: string;
  problems: string[];
}

/**
 * Something wrong with a skill. When `name` is set and the skill is still served, only the listed
 * file was skipped (the problem says "skipped"); otherwise the whole skill was rejected.
 */
export interface SkillProblem {
  product: string;
  skill_dir: string;
  name?: string;
  problems: string[];
}

export interface Discovery {
  scanned_at: string;
  products: DiscoveredProduct[];
  rejected: RejectedManifest[];
  skill_problems: SkillProblem[];
  notes: string[];
  fingerprint: string;
}

/** The skill caps; the defaults are the exported constants. Tests lower them. */
export interface SkillLimits {
  fileMaxBytes: number;
  maxFiles: number;
  skillMaxBytes: number;
  allSkillsMaxBytes: number;
  productMaxSkills: number;
  productMaxBytes: number;
}

const DEFAULT_LIMITS: SkillLimits = {
  fileMaxBytes: SKILL_FILE_MAX_BYTES,
  maxFiles: SKILL_MAX_FILES,
  skillMaxBytes: SKILL_MAX_BYTES,
  allSkillsMaxBytes: ALL_SKILLS_MAX_BYTES,
  productMaxSkills: PRODUCT_MAX_SKILLS,
  productMaxBytes: PRODUCT_MAX_BYTES,
};

export interface DiscoverOptions {
  /** Lower (or change) the skill caps. */
  limits?: Partial<SkillLimits>;
  /** Skill names a product may not take. Default: the built-in skills. */
  builtinSkillNames?: string[];
  /** Most product skills in all. Default: 100 minus the built-ins. */
  maxSkills?: number;
  log?: (level: string, msg: string) => void;
}

// ---- bundle folders ----------------------------------------------------------------------------

interface Base {
  /** Real path of the bundle folder. */
  real: string;
  key: string;
  ids: string[];
}

const isWin = process.platform === "win32";
const keyOf = (p: string): string => (isWin ? p.toLowerCase() : p);

/** `file:///C:/a%20b/` or a plain path -> a plain path. */
function toPlainPath(p: string): string {
  let s = p.trim();
  if (/^file:/i.test(s)) {
    s = s.replace(/^file:/i, "");
    s = s.replace(/^\/\//, ""); // authority marker: file:///x -> /x
    try {
      s = decodeURIComponent(s);
    } catch {
      /* keep the undecoded text */
    }
    if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1); // /C:/x -> C:/x
  }
  return s;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.promises.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function walkUpToBundle(mainPath: string): Promise<string | null> {
  let dir = path.dirname(path.resolve(toPlainPath(mainPath)));
  for (let i = 0; i <= 5; i++) {
    if (await exists(path.join(dir, "CSXS", "manifest.xml"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

async function baseOf(ext: CepExtensionInfo): Promise<string | null> {
  let candidate: string | null = null;
  if (typeof ext.basePath === "string" && ext.basePath.trim()) candidate = path.resolve(toPlainPath(ext.basePath));
  else if (typeof ext.mainPath === "string" && ext.mainPath.trim()) candidate = await walkUpToBundle(ext.mainPath);
  if (!candidate) return null;
  try {
    return await fs.promises.realpath(candidate);
  } catch {
    return null;
  }
}

async function resolveBases(cep: CepBridge, notes: string[]): Promise<{ bases: Base[]; failed: boolean }> {
  let list: CepExtensionInfo[];
  try {
    const got = await cep.listExtensions();
    list = Array.isArray(got) ? got : [];
  } catch (e) {
    notes.push(`Could not list the installed extensions: ${msgOf(e)}`);
    return { bases: [], failed: true };
  }
  const map = new Map<string, Base>();
  let skipped = 0;
  for (const ext of list) {
    if (!ext || typeof ext.id !== "string" || !ext.id) continue;
    let real: string | null = null;
    try {
      real = await baseOf(ext);
    } catch {
      real = null;
    }
    if (!real) {
      skipped++;
      continue;
    }
    const key = keyOf(real);
    const b = map.get(key);
    if (b) {
      if (!b.ids.includes(ext.id)) b.ids.push(ext.id);
    } else map.set(key, { real, key, ids: [ext.id] });
  }
  if (skipped > 0) notes.push(`${skipped} extension(s) have no usable base folder and were skipped.`);
  const bases = Array.from(map.values());
  for (const b of bases) b.ids.sort();
  bases.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { bases, failed: false };
}

function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isInside(root: string, p: string): boolean {
  const rel = path.relative(keyOf(root), keyOf(p));
  return !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
}

/** Untrusted text for a message: control characters replaced, cut to `max` characters. */
function clip(s: string, max = 120): string {
  // eslint-disable-next-line no-control-regex
  const clean = String(s).replace(/[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}]/gu, "?");
  return clean.length > max ? clean.slice(0, max) + "..." : clean;
}

const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** At most `cap` entries of a folder (opendir, so a folder of millions is not read whole), sorted by name; `more` when there were others. */
async function readDirCapped(dir: string, cap: number): Promise<{ entries: fs.Dirent[]; more: boolean }> {
  const handle = await fs.promises.opendir(dir);
  const entries: fs.Dirent[] = [];
  let more = false;
  try {
    for await (const ent of handle) {
      if (entries.length >= cap) {
        more = true;
        break;
      }
      entries.push(ent);
    }
  } finally {
    try {
      await handle.close();
    } catch {
      /* already closed by the iterator */
    }
  }
  entries.sort(byName);
  return { entries, more };
}

// ---- fingerprint -------------------------------------------------------------------------------

async function statStamp(p: string): Promise<string | null> {
  try {
    const st = await fs.promises.stat(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

async function fingerprintOf(bases: Base[], failed: boolean): Promise<string> {
  if (failed) return "list-failed";
  const lines: string[] = [];
  for (const b of bases) {
    for (const id of b.ids) lines.push(`${id}|${b.key}`);
    const stamp = await statStamp(path.join(b.real, "mcp", "actions.json"));
    if (stamp === null) continue;
    lines.push(`${b.key}|actions|${stamp}`);
    // Skill edits matter too: the SKILL.md of every skill dir, and the skills dir itself.
    const skillsDir = path.join(b.real, "mcp", "skills");
    lines.push(`${b.key}|skills|${(await statStamp(skillsDir)) ?? "-"}`);
    let dirs: string[] = [];
    try {
      dirs = (await readDirCapped(skillsDir, SKILL_DIRS_MAX)).entries.map((e) => e.name);
    } catch {
      /* no skills dir */
    }
    for (const d of dirs) {
      const s = await statStamp(path.join(skillsDir, d, "SKILL.md"));
      if (s !== null) lines.push(`${b.key}|skill|${d}|${s}`);
    }
  }
  lines.sort();
  return crypto.createHash("sha256").update(lines.join("\n"), "utf8").digest("hex");
}

/** A cheap change detector: extension ids and bundle folders, and the mtime and size of each product's actions.json and SKILL.md files. */
export async function discoveryFingerprint(cep: CepBridge): Promise<string> {
  try {
    const { bases, failed } = await resolveBases(cep, []);
    return await fingerprintOf(bases, failed);
  } catch (e) {
    return `error:${msgOf(e)}`;
  }
}

// ---- reading files -----------------------------------------------------------------------------

/** UTF-8 text with one leading BOM removed and CRLF turned into LF. */
function normaliseText(buf: Buffer): string {
  let text = buf.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.replace(/\r\n/g, "\n");
}

// ---- skills ------------------------------------------------------------------------------------

interface SkillBudget {
  maxSkills: number;
  skillCount: number;
  totalBytes: number;
  names: Set<string>;
  limits: SkillLimits;
}

async function listFiles(skillReal: string, problems: string[]): Promise<string[]> {
  // Relative paths (with `/`) of the .md files under the skill dir.
  const out: string[] = [];
  let visited = 0;
  let cut = false;
  // Real paths of the folders already walked: a link back to an ancestor (or a repeat) is walked once, not again.
  const seen = new Set<string>([keyOf(skillReal)]);
  async function walk(dirReal: string, rel: string[], depth: number): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = (await readDirCapped(dirReal, Math.max(1, SKILL_WALK_MAX_ENTRIES - visited + 1))).entries;
    } catch (e) {
      problems.push(`could not read ${clip(rel.join("/")) || "the skill folder"}: ${clip(msgOf(e), 200)}`);
      return;
    }
    for (const ent of entries) {
      if (++visited > SKILL_WALK_MAX_ENTRIES) {
        if (!cut) problems.push(`the rest of the skill folder was skipped: over ${SKILL_WALK_MAX_ENTRIES} files and folders`);
        cut = true;
        return;
      }
      // SKILL.md is always served first; on a case-insensitive file system skill.md is the same file.
      if (depth === 0 && ent.name.toLowerCase() === "skill.md") continue;
      const relPath = [...rel, ent.name];
      const shown = clip(relPath.join("/"));
      let isDir = ent.isDirectory();
      let isFile = ent.isFile();
      const full = path.join(dirReal, ent.name);
      let realDir = full;
      const isLink = ent.isSymbolicLink();
      if (isLink || isDir) {
        // A link (or a Windows junction) is followed only when it stays inside the skill folder. Folders are
        // resolved too: Node before 22 (CEP's 17.7.2 among them) reports a Windows junction as a plain folder.
        try {
          const target = await fs.promises.realpath(full);
          if (!isInside(skillReal, target)) {
            problems.push(`${shown} skipped: it points outside the skill folder`);
            continue;
          }
          if (isLink) {
            const st = await fs.promises.stat(target);
            isDir = st.isDirectory();
            isFile = st.isFile();
          }
          realDir = target;
        } catch {
          problems.push(`${shown} skipped: a broken link`);
          continue;
        }
      }
      if (isDir) {
        if (!PATH_SEGMENT_RE.test(ent.name)) {
          problems.push(`${shown}/ skipped: folder names use letters, digits, dot, underscore and hyphen only`);
          continue;
        }
        if (depth + 1 > SKILL_MAX_DEPTH) {
          problems.push(`${shown}/ skipped: deeper than ${SKILL_MAX_DEPTH} folders`);
          continue;
        }
        const k = keyOf(realDir);
        if (seen.has(k)) {
          problems.push(`${shown}/ skipped: it is a folder that is already listed (a link to itself or to a parent folder)`);
          continue;
        }
        seen.add(k);
        await walk(realDir, relPath, depth + 1);
      } else if (isFile) {
        if (!ent.name.endsWith(".md")) continue; // only Markdown is served
        if (!PATH_SEGMENT_RE.test(ent.name)) {
          problems.push(`${shown} skipped: file names use letters, digits, dot, underscore and hyphen only`);
          continue;
        }
        out.push(relPath.join("/"));
      }
    }
  }
  await walk(skillReal, [], 0);
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

interface ReadRule {
  fileMaxBytes: number;
  /** Why a file of `size` bytes does not fit the running budgets (checked against the stat size, before any read), or null. */
  fits?: (size: number) => string | null;
}

async function readSkillFile(
  skillReal: string,
  rel: string,
  rule: ReadRule
): Promise<{ file?: DiscoveredSkillFile; problem?: string; budget?: boolean }> {
  const full = path.join(skillReal, ...rel.split("/"));
  const shown = clip(rel);
  try {
    const real = await fs.promises.realpath(full);
    if (!isInside(skillReal, real)) return { problem: `${shown} skipped: it points outside the skill folder` };
    const st = await fs.promises.stat(real);
    if (!st.isFile()) return { problem: `${shown} skipped: not a regular file` };
    if (st.size > rule.fileMaxBytes) return { problem: `${shown} skipped: ${st.size} bytes, over the ${rule.fileMaxBytes} byte limit` };
    const why = rule.fits ? rule.fits(st.size) : null;
    if (why) return { problem: `${shown} skipped: ${why}`, budget: true };
    const buf = await fs.promises.readFile(real);
    const text = normaliseText(buf);
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > rule.fileMaxBytes) return { problem: `${shown} skipped: over the ${rule.fileMaxBytes} byte limit` };
    return {
      file: {
        path: rel,
        text,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        size: bytes.length,
        mimeType: "text/markdown",
      },
    };
  } catch (e) {
    return { problem: `${shown} skipped: ${clip(msgOf(e), 200)}` };
  }
}

/** A longer installed product whose prefix a skill name of a shorter product would also fit. */
interface LongerProduct {
  product: string;
  prefix: string;
}

async function readSkills(
  product: string,
  baseReal: string,
  budget: SkillBudget,
  skillProblems: SkillProblem[],
  longer: LongerProduct[] = []
): Promise<DiscoveredSkill[]> {
  const skillsDir = path.join(baseReal, "mcp", "skills");
  const L = budget.limits;
  let skillsReal: string;
  let dirs: string[];
  let moreDirs = false;
  try {
    skillsReal = await fs.promises.realpath(skillsDir);
    if (!isInside(baseReal, skillsReal)) {
      skillProblems.push({ product, skill_dir: "", problems: ["mcp/skills points outside the bundle folder"] });
      return [];
    }
    const got = await readDirCapped(skillsReal, SKILL_DIRS_MAX);
    dirs = got.entries.map((e) => e.name);
    moreDirs = got.more;
  } catch {
    return []; // no skills
  }
  const skills: DiscoveredSkill[] = [];
  if (moreDirs) {
    skillProblems.push({ product, skill_dir: "", problems: [`mcp/skills holds more than ${SKILL_DIRS_MAX} entries; only ${SKILL_DIRS_MAX} of them were looked at`] });
  }
  let productCount = 0;
  let productBytes = 0;
  for (const dir of dirs) {
    const reject = (problems: string[], name?: string): void => {
      skillProblems.push({ product, skill_dir: clip(dir), ...(name ? { name } : {}), problems });
    };
    if (budget.skillCount >= budget.maxSkills) {
      // Not read at all: the server already offers as many skills as it may.
      reject([`not read: over the ${SERVER_MAX_SKILLS} skills a server may offer`]);
      continue;
    }
    if (productCount >= L.productMaxSkills) {
      reject([`not read: over the ${L.productMaxSkills} skills one product may offer`]);
      continue;
    }
    let skillReal: string;
    try {
      skillReal = await fs.promises.realpath(path.join(skillsReal, dir));
      if (!(await fs.promises.stat(skillReal)).isDirectory()) continue;
      if (!isInside(skillsReal, skillReal)) {
        reject(["the folder points outside mcp/skills"]);
        continue;
      }
      if (!(await exists(path.join(skillReal, "SKILL.md")))) continue; // not a skill
    } catch {
      continue;
    }

    // Bytes of this skill accepted so far; every file is checked against the budgets by its stat size before it is read.
    let bytes = 0;
    const fits = (size: number): string | null => {
      if (bytes + size > L.skillMaxBytes) return `over ${L.skillMaxBytes} bytes in one skill`;
      if (productBytes + bytes + size > L.productMaxBytes) return `over ${L.productMaxBytes} bytes across one product's skills`;
      if (budget.totalBytes + bytes + size > L.allSkillsMaxBytes) return `over ${L.allSkillsMaxBytes} bytes across all product skills`;
      return null;
    };

    const md = await readSkillFile(skillReal, "SKILL.md", { fileMaxBytes: L.fileMaxBytes, fits });
    if (!md.file) {
      reject([(md.problem ?? "SKILL.md could not be read").replace(" skipped: ", " rejected: ")]);
      continue;
    }
    let fm: Record<string, unknown>;
    try {
      fm = parseFrontmatter(md.file.text).frontmatter;
    } catch (e) {
      reject([`SKILL.md frontmatter: ${clip(msgOf(e), 300)}`]);
      continue;
    }
    const fmProblems = validateSkillFrontmatter(fm);
    if (fmProblems.length > 0) {
      // The name is not reported: it failed validation, so it may be anything (a megabyte of text).
      reject(fmProblems.slice(0, 10).map((p) => `SKILL.md frontmatter: ${clip(p, 300)}`));
      continue;
    }
    const name = fm.name as string;
    if (!skillNameFitsProduct(name, product)) {
      reject([`skill name "${name}" must be the product's skill prefix or start with it plus "-" (product "${product}")`], name);
      continue;
    }
    const owner = longer.find((l) => name === l.prefix || name.startsWith(l.prefix + "-"));
    if (owner) {
      reject([`skill name "${name}" belongs to product ${owner.product} (its skill prefix "${owner.prefix}" is longer)`], name);
      continue;
    }
    if (budget.names.has(name)) {
      reject([`skill name "${name}" is already taken by another skill`], name);
      continue;
    }
    if (budget.skillCount >= budget.maxSkills) {
      reject([`over the ${SERVER_MAX_SKILLS} skills a server may offer`], name);
      continue;
    }

    const problems: string[] = [];
    const rels = await listFiles(skillReal, problems);
    const files: DiscoveredSkillFile[] = [md.file];
    bytes = md.file.size;
    // Files attempted (accepted or not) count against the cap, and the first budget failure ends the skill:
    // a hostile skill must not make the server read thousands of files it will throw away.
    let attempted = 1;
    for (const rel of rels) {
      if (rel === "SKILL.md") continue;
      if (++attempted > L.maxFiles) {
        problems.push(`${clip(rel)} skipped: over ${L.maxFiles} files in one skill; the rest was skipped`);
        break;
      }
      const r = await readSkillFile(skillReal, rel, { fileMaxBytes: L.fileMaxBytes, fits });
      if (!r.file) {
        problems.push(r.problem ?? `${clip(rel)} skipped`);
        if (r.budget) {
          problems.push("the rest of the skill was skipped: a size budget is used up");
          break;
        }
        continue;
      }
      files.push(r.file);
      bytes += r.file.size;
    }
    budget.names.add(name);
    budget.skillCount++;
    budget.totalBytes += bytes;
    productCount++;
    productBytes += bytes;
    if (problems.length > 0) reject(problems, name);
    skills.push({
      name,
      product,
      dir,
      uri: `skill://${name}/SKILL.md`,
      frontmatter: fm as DiscoveredSkill["frontmatter"],
      files,
    });
  }
  return skills;
}

// ---- products ----------------------------------------------------------------------------------

interface Candidate {
  base: Base;
  manifestPath: string;
  manifest: ProductManifest;
  warnings: string[];
}

async function readManifest(
  base: Base,
  rejected: RejectedManifest[]
): Promise<Candidate | null> {
  const manifestPath = path.join(base.real, "mcp", "actions.json");
  const reject = (problems: string[], extra: { product?: string; version?: string } = {}): null => {
    rejected.push({ base_path: base.real, manifest_path: manifestPath, extension_ids: base.ids, ...extra, problems });
    return null;
  };
  let real: string;
  try {
    real = await fs.promises.realpath(manifestPath);
  } catch {
    return null; // absent: not a product
  }
  try {
    if (!isInside(base.real, real)) return reject(["mcp/actions.json points outside the bundle folder"]);
    const st = await fs.promises.stat(real);
    if (!st.isFile()) return reject(["mcp/actions.json is not a regular file"]);
    if (st.size > MANIFEST_MAX_BYTES) return reject([`actions.json is larger than ${MANIFEST_MAX_BYTES} bytes (${st.size})`]);
    const text = (await fs.promises.readFile(real)).toString("utf8");
    const check = parseManifestText(text);
    if (!check.ok) {
      return reject(check.problems, { ...(check.product ? { product: check.product } : {}), ...(check.version ? { version: check.version } : {}) });
    }
    if (!base.ids.includes(check.manifest.panel_extension_id)) {
      return reject([`panel_extension_id ${check.manifest.panel_extension_id} is not an extension of this bundle`], {
        product: check.manifest.product,
        version: check.manifest.version,
      });
    }
    return { base, manifestPath, manifest: check.manifest, warnings: check.warnings };
  } catch (e) {
    return reject([`actions.json could not be read: ${msgOf(e)}`]);
  }
}

function emptyDiscovery(notes: string[], fingerprint: string): Discovery {
  return { scanned_at: new Date().toISOString(), products: [], rejected: [], skill_problems: [], notes, fingerprint };
}

/** Scans the installed extensions for products. Never throws. */
export async function discoverProducts(cep: CepBridge, opts: DiscoverOptions = {}): Promise<Discovery> {
  const notes: string[] = [];
  try {
    const builtins = opts.builtinSkillNames ?? MCP_SKILLS.map((s) => s.name);
    const { bases, failed } = await resolveBases(cep, notes);
    const fingerprint = await fingerprintOf(bases, failed);
    if (failed) return emptyDiscovery(notes, fingerprint);

    const rejected: RejectedManifest[] = [];
    const skillProblems: SkillProblem[] = [];
    const candidates: Candidate[] = [];
    for (const base of bases) {
      const c = await readManifest(base, rejected);
      if (!c) continue;
      // A product whose skill prefix covers a built-in skill name would let its skills pass for chroma-ae's own.
      const prefix = skillPrefixOf(c.manifest.product);
      const covered = builtins.find((b) => b === prefix || b.startsWith(prefix + "-"));
      if (covered !== undefined) {
        rejected.push({
          base_path: base.real,
          manifest_path: c.manifestPath,
          extension_ids: base.ids,
          product: c.manifest.product,
          version: c.manifest.version,
          problems: [`its skills could pass for chroma-ae's own (${clip(covered)}): the skill prefix "${prefix}" covers a built-in skill name`],
        });
        continue;
      }
      candidates.push(c);
    }

    // One winner per product name: newest version, then first by base path.
    const byProduct = new Map<string, Candidate[]>();
    for (const c of candidates) {
      const list = byProduct.get(c.manifest.product) ?? [];
      list.push(c);
      byProduct.set(c.manifest.product, list);
    }
    const winners: Array<{ c: Candidate; shadowed: DiscoveredProduct["shadowed"] }> = [];
    for (const [product, list] of byProduct) {
      list.sort((a, b) => compareVersions(b.manifest.version, a.manifest.version) || (a.base.key < b.base.key ? -1 : a.base.key > b.base.key ? 1 : 0));
      const [win, ...rest] = list;
      const shadowed = rest.map((r) => ({ version: r.manifest.version, base_path: r.base.real, extension_ids: r.base.ids }));
      for (const r of rest) {
        notes.push(
          `Two extensions claim product "${product}": using ${win.manifest.version} at ${win.base.real}; ignoring ${r.manifest.version} at ${r.base.real}.`
        );
      }
      winners.push({ c: win, shadowed });
    }
    winners.sort((a, b) => (a.c.manifest.product < b.c.manifest.product ? -1 : a.c.manifest.product > b.c.manifest.product ? 1 : 0));

    const budget: SkillBudget = {
      maxSkills: opts.maxSkills ?? Math.max(0, SERVER_MAX_SKILLS - builtins.length),
      skillCount: 0,
      totalBytes: 0,
      names: new Set(builtins),
      limits: { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) },
    };
    const products: DiscoveredProduct[] = [];
    for (const { c, shadowed } of winners) {
      const m = c.manifest;
      let skills: DiscoveredSkill[] = [];
      try {
        const prefix = skillPrefixOf(m.product);
        const longer: LongerProduct[] = winners
          .map((w) => ({ product: w.c.manifest.product, prefix: skillPrefixOf(w.c.manifest.product) }))
          .filter((o) => o.prefix.length > prefix.length && o.prefix.startsWith(prefix + "-"));
        skills = await readSkills(m.product, c.base.real, budget, skillProblems, longer);
      } catch (e) {
        skillProblems.push({ product: m.product, skill_dir: "", problems: [`skills could not be read: ${msgOf(e)}`] });
      }
      products.push({
        product: m.product,
        name: m.name,
        version: m.version,
        panel_extension_id: m.panel_extension_id,
        extension_ids: c.base.ids,
        base_path: c.base.real,
        manifest_path: c.manifestPath,
        actions: m.actions,
        skills,
        warnings: c.warnings,
        shadowed,
      });
    }
    for (const r of rejected) opts.log?.("warn", `Product manifest rejected at ${r.manifest_path}: ${r.problems.join("; ")}`);
    return { scanned_at: new Date().toISOString(), products, rejected, skill_problems: skillProblems, notes, fingerprint };
  } catch (e) {
    notes.push(`Product discovery failed: ${msgOf(e)}`);
    return emptyDiscovery(notes, `error:${msgOf(e)}`);
  }
}
