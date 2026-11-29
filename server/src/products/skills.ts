/**
 * Product skills as MCP skills (skill:// URIs), built from the cached product discovery.
 * Every function is total: without a runtime, or on any error, the answer is empty / undefined.
 * Built-in skills are served by guidance/mcp-skills.ts; names never clash (discovery rejects them).
 */
import type { McpSkillEntry, McpSkillResourceListing } from "../guidance/mcp-skills.js";
import { SKILL_URI_SCHEME } from "../guidance/mcp-skills.js";
import type { ToolContext } from "../tools/common.js";
import type { DiscoveredSkill } from "./discovery.js";
import { productRuntime } from "./runtime.js";

async function discoveredSkills(ctx: ToolContext): Promise<DiscoveredSkill[]> {
  try {
    const rt = productRuntime(ctx);
    if (!rt) return [];
    const d = await rt.discover();
    const out: DiscoveredSkill[] = [];
    for (const p of d.products) out.push(...p.skills);
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return out;
  } catch {
    return [];
  }
}

const rootOf = (s: DiscoveredSkill): string => `${SKILL_URI_SCHEME}${s.name}/`;

/**
 * The first `# ` heading of a file. Product text is untrusted, so no lazy-quantifier pattern (`(.+?)\s*$` is
 * quadratic on a long run of spaces): a greedy line match, trimmed and capped.
 */
function headingOf(text: string): string | undefined {
  const m = /^# +(.*)$/m.exec(text);
  const title = m ? m[1].trim().slice(0, 200) : "";
  return title || undefined;
}

function entryOf(s: DiscoveredSkill): McpSkillEntry {
  const root = rootOf(s);
  return {
    uri: s.uri,
    frontmatter: JSON.parse(JSON.stringify(s.frontmatter)) as McpSkillEntry["frontmatter"],
    resources: s.files.map((f) => ({ uri: root + f.path, digest: `sha256:${f.sha256}`, size: f.size })),
  };
}

/** Every product skill, sorted by name. */
export async function productSkillEntries(ctx: ToolContext): Promise<McpSkillEntry[]> {
  try {
    return (await discoveredSkills(ctx)).map(entryOf);
  } catch {
    return [];
  }
}

/** The product skill whose SKILL.md uri is exactly `uri`. */
export async function getProductSkill(ctx: ToolContext, uri: string): Promise<McpSkillEntry | undefined> {
  try {
    if (typeof uri !== "string" || !uri.startsWith(SKILL_URI_SCHEME)) return undefined;
    const s = (await discoveredSkills(ctx)).find((x) => x.uri === uri);
    return s ? entryOf(s) : undefined;
  } catch {
    return undefined;
  }
}

/** The text of a file listed in a product skill's manifest. */
export async function readProductSkillFile(
  ctx: ToolContext,
  uri: string
): Promise<{ uri: string; mimeType: string; text: string } | undefined> {
  try {
    if (typeof uri !== "string" || !uri.startsWith(SKILL_URI_SCHEME)) return undefined;
    for (const s of await discoveredSkills(ctx)) {
      const root = rootOf(s);
      if (!uri.startsWith(root)) continue;
      const rel = uri.slice(root.length);
      const f = s.files.find((x) => x.path === rel);
      if (f) return { uri, mimeType: f.mimeType, text: f.text };
    }
  } catch {
    /* fall through */
  }
  return undefined;
}

/** Every file of every product skill as a resources/list entry: skills sorted by name, SKILL.md first. */
export async function productSkillResources(ctx: ToolContext): Promise<McpSkillResourceListing[]> {
  try {
    const out: McpSkillResourceListing[] = [];
    for (const s of await discoveredSkills(ctx)) {
      const root = rootOf(s);
      for (const f of s.files) {
        if (f.path === "SKILL.md") {
          out.push({
            uri: root + f.path,
            name: String(s.frontmatter.name),
            description: String(s.frontmatter.description),
            mimeType: f.mimeType,
            size: f.size,
          });
        } else {
          const title = headingOf(f.text);
          out.push({ uri: root + f.path, name: f.path, ...(title ? { title } : {}), mimeType: f.mimeType, size: f.size });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}
