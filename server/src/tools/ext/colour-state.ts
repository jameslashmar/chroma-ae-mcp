/**
 * server/src/tools/ext/colour-state.ts
 *
 * What the project's colour management is, and what an EXR/HDR import is likely to
 * run into. Read-only: nothing here changes After Effects or any file. After Effects
 * has no scripting call that sets a footage item's colour space, so the tools only
 * report and warn; the user changes the colour space by hand (Interpret Footage >
 * Color, or Project Settings > Color).
 *
 * - colourState: the engine (ocio / adobe / off / unknown) from the ae_project_settings read.
 * - parseOcioFileRules: a tolerant line parser for an OCIO config's roles and file_rules.
 * - colourWarnings: plain messages for the files being imported.
 * - loadOcioRules: reads a config file with Node fs (read-only, size capped).
 *
 * Wording rule for the messages: "After Effects assigns / has" only for documented behaviour
 * (working space, bit depth); "is reported to" for what is only reported (colour
 * management system, OCIO configuration file, which rule an EXR gets).
 */

import * as fs from "node:fs";

export type ColourEngine = "ocio" | "adobe" | "off" | "unknown";

/** The part of the ae_project_settings read this module needs. */
export interface ColourInfoInput {
  bits_per_channel?: number;
  working_space?: string;
  linearize_working_space?: boolean;
  ocio_config_path?: string;
  probed?: { found?: Record<string, unknown> };
}

export interface ColourState {
  engine: ColourEngine;
  ocio_config?: string;
  ocio_config_path?: string;
  working_space: string | null;
  bits_per_channel: number | null;
  linearize_working_space: boolean | null;
}

export interface OcioRule {
  name: string;
  colorspace: string;
  extension?: string;
  pattern?: string;
}

export interface OcioFileRules {
  scene_linear?: string;
  default_rule?: string;
  rules: OcioRule[];
}

export interface ColourWarning {
  code: string;
  severity: "warn" | "info";
  message: string;
}

/** No working space. After Effects 27.0.1 (macOS) reads it back as "None", not "": measured live 2026-12-12. */
const noWorkingSpace = (ws: string): boolean => ws === "" || ws === "None";

export function colourState(info: ColourInfoInput): ColourState {
  const found = info.probed?.found ?? {};
  const ws = typeof info.working_space === "string" ? info.working_space : null;
  const cms = found.colorManagementSystem;
  let engine: ColourEngine = "unknown";
  if (typeof cms === "number") {
    if (cms === 1) engine = "ocio";
    else if (cms === 0 && ws !== null) engine = noWorkingSpace(ws) ? "off" : "adobe";
  } else if (cms === undefined && ws !== null) {
    engine = noWorkingSpace(ws) ? "off" : "adobe";
  }
  const cfg = found.ocioConfigurationFile;
  return {
    engine,
    ...(typeof cfg === "string" && cfg !== "" ? { ocio_config: cfg } : {}),
    ...(typeof info.ocio_config_path === "string" && info.ocio_config_path !== "" ? { ocio_config_path: info.ocio_config_path } : {}),
    working_space: ws,
    bits_per_channel: typeof info.bits_per_channel === "number" ? info.bits_per_channel : null,
    linearize_working_space: typeof info.linearize_working_space === "boolean" ? info.linearize_working_space : null,
  };
}

// ---------- OCIO config parsing ----------

function unquote(v: string): string {
  const t = v.trim();
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) return t.substring(1, t.length - 1);
  return t;
}

/** Splits on `sep` outside quotes. */
function splitOutsideQuotes(s: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      cur += ch;
      if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (ch === sep) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/** `key: value` pairs from the inside of a flow mapping ({a: b, c: "d, e"}). */
function parseFlowMapping(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of splitOutsideQuotes(body, ",")) {
    const kv = splitOutsideQuotes(part, ":");
    if (kv.length < 2) continue;
    const key = unquote(kv[0]);
    const val = unquote(kv.slice(1).join(":"));
    if (key) out[key] = val;
  }
  return out;
}

function braceBody(line: string): string | null {
  const a = line.indexOf("{");
  const b = line.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  return line.substring(a + 1, b);
}

function stripComment(line: string): string {
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.substring(0, i);
    }
  }
  return line;
}

/** The scene_linear role and the file rules of an OCIO config; empty rules for a v1 config. */
export function parseOcioFileRules(text: string): OcioFileRules {
  const out: OcioFileRules = { rules: [] };
  let section = "";
  for (const raw of String(text).split(/\r?\n/)) {
    const line = stripComment(raw).replace(/\s+$/, "");
    if (line.trim() === "") continue;
    const top = /^([A-Za-z_][\w ]*):(.*)$/.exec(line);
    if (top) {
      section = top[1].trim();
      if (section === "roles") {
        const body = braceBody(top[2]);
        if (body !== null) {
          const sl = parseFlowMapping(body).scene_linear;
          if (sl) out.scene_linear = sl;
        }
      }
      continue;
    }
    if (section === "roles") {
      const m = /^\s+scene_linear\s*:\s*(.+)$/.exec(line);
      if (m) {
        const v = unquote(m[1]);
        if (v) out.scene_linear = v;
      }
    } else if (section === "file_rules") {
      if (!/^\s*-/.test(line)) continue;
      const body = braceBody(line);
      if (body === null) continue;
      const kv = parseFlowMapping(body);
      if (!kv.name || kv.colorspace === undefined) continue;
      const rule: OcioRule = { name: kv.name, colorspace: kv.colorspace };
      if (kv.extension !== undefined) rule.extension = kv.extension;
      if (kv.pattern !== undefined) rule.pattern = kv.pattern;
      out.rules.push(rule);
    }
  }
  for (const r of out.rules) {
    if (r.name.toLowerCase() === "default") {
      out.default_rule = r.colorspace;
      break;
    }
  }
  return out;
}

export const OCIO_MAX_BYTES = 4 * 1024 * 1024;
export const OCIO_MAX_RULES = 40;

/** Reads and parses a config with Node fs; null when it is not a readable regular file of at most 4 MB. Never writes. */
export function loadOcioRules(configPath: unknown): (OcioFileRules & { rules_truncated?: true }) | null {
  if (typeof configPath !== "string" || configPath === "") return null;
  try {
    const st = fs.statSync(configPath);
    if (!st.isFile() || st.size > OCIO_MAX_BYTES) return null;
    const parsed = parseOcioFileRules(fs.readFileSync(configPath, "utf8"));
    if (parsed.rules.length > OCIO_MAX_RULES) return { ...parsed, rules: parsed.rules.slice(0, OCIO_MAX_RULES), rules_truncated: true };
    return parsed;
  } catch {
    return null;
  }
}

// ---------- warnings ----------

const SCENE_LINEAR_EXT = /(^|\.)(exr|hdr)$/i;

/** True when the file path or extension is an EXR or HDR (a scene-linear candidate). */
export const isSceneLinearFile = (file: string): boolean => SCENE_LINEAR_EXT.test(String(file).trim());

function exrRule(rules: OcioFileRules): OcioRule | undefined {
  return rules.rules.find((r) => r.name.toLowerCase() !== "default" && typeof r.extension === "string" && /^(\*\.)?\.?exr$/i.test(r.extension.trim()));
}

export function colourWarnings(state: ColourState, rules: OcioFileRules | null, files: string[]): ColourWarning[] {
  if (!files.some(isSceneLinearFile)) return [];
  const out: ColourWarning[] = [];
  const bits = state.bits_per_channel;
  if (bits === 8 || bits === 16) {
    out.push({
      code: "bit_depth_clips_float",
      severity: "warn",
      message: `The project is ${bits} bits per channel, so After Effects clips the values above 1.0 that EXR and HDR files hold. Set Project Settings > Color > Depth to 32 bits per channel.`,
    });
  }
  switch (state.engine) {
    case "ocio": {
      if (rules && rules.default_rule !== undefined) {
        const def = rules.default_rule;
        const sl = rules.scene_linear;
        const ex = exrRule(rules);
        const exNote = ex ? ` The config also has a rule "${ex.name}" for the exr extension (${ex.colorspace}), but After Effects is reported to use the Default rule for EXR files.` : "";
        if (sl === undefined) {
          out.push({
            code: "ocio_default_rule",
            severity: "info",
            message: `Colour management is reported to be OCIO. After Effects is reported to give EXR files the colour space of the config's Default rule, "${def}"; the config names no scene_linear role to compare it with. Check the imported items in Interpret Footage > Color.${exNote}`,
          });
        } else if (sl.toLowerCase() === def.toLowerCase()) {
          out.push({
            code: "ocio_default_rule",
            severity: "info",
            message: `Colour management is reported to be OCIO. After Effects is reported to give EXR files the colour space of the config's Default rule, "${def}", which is the config's scene_linear role. If the renders are in that space, nothing needs changing; check the imported items in Interpret Footage > Color.${exNote}`,
          });
        } else {
          out.push({
            code: "ocio_default_rule",
            severity: "warn",
            message: `Colour management is reported to be OCIO. After Effects is reported to give EXR files the colour space of the config's Default rule, "${def}", but the config's scene_linear role is "${sl}". If the renders are in "${sl}", set the colour space of the imported items by hand in Interpret Footage > Color.${exNote}`,
          });
        }
      } else {
        out.push({
          code: "ocio_rule_unknown",
          severity: "info",
          message: rules
            ? "Colour management is reported to be OCIO, and the config has no Default file rule to read (an OCIO v1 config has no file rules). Check the media colour space of the imported items in Interpret Footage > Color."
            : "Colour management is reported to be OCIO, but the config could not be read here. The media colour space comes from the config's file rules; check it on the imported items in Interpret Footage > Color.",
        });
      }
      break;
    }
    case "adobe": {
      out.push({
        code: "adobe_profile_not_set_by_script",
        severity: "info",
        message: `Colour management is Adobe (ICC), working space "${state.working_space ?? ""}". A file's own profile comes from its embedded profile or After Effects' interpretation rules, not from the MCP; to change it, use Interpret Footage > Color.`,
      });
      break;
    }
    case "off": {
      out.push({
        code: "colour_management_off",
        severity: "info",
        message: "The project has no working colour space (None), so it is not colour managed through a working space. To manage colour, set one in Project Settings > Color.",
      });
      break;
    }
    default: {
      out.push({
        code: "colour_state_unknown",
        severity: "info",
        message: "The project's colour management state could not be read, so the colour space of the imported files is not known. Check Project Settings > Color and Interpret Footage > Color.",
      });
    }
  }
  return out;
}
