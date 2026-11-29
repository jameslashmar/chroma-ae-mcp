// Validation of a product's mcp/actions.json. A manifest comes from a third-party extension folder
// and can be hostile or broken, so nothing here throws, every lookup on untrusted objects goes through
// hasOwnProperty, recursion is bounded and no RegExp is built from manifest data. Pure: it ships in
// the panel bundle.

import { checkInputSchema, SCHEMA_MAX_DEPTH, SCHEMA_MAX_NODES, type JsonSchema } from "./args-schema.js";

export const MANIFEST_SCHEMA_VERSION = 1;
export const MANIFEST_MAX_BYTES = 1_048_576;
export const MAX_ACTIONS = 100;
export const DEFAULT_ACTION_TIMEOUT_MS = 120_000;
export const MIN_ACTION_TIMEOUT_MS = 1_000;
export const MAX_ACTION_TIMEOUT_MS = 1_800_000;
/**
 * A lowercase letter, then lowercase letters and digits in words joined by single underscores, at most 40 characters
 * (checked separately). No double or trailing underscore: the skill prefix (`_` -> `-`) must be a valid skill name.
 */
export const PRODUCT_NAME_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
export const PRODUCT_NAME_MAX = 40;
export const ACTION_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const EXTENSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Limits on the whole input_schema JSON (every keyword, defaults and examples included). */
export const INPUT_SCHEMA_MAX_DEPTH = 40;
export const INPUT_SCHEMA_MAX_VALUES = 20000;
const MAX_PROBLEMS = 50;
const MAX_WARNINGS = 20;
const VERSION_RE = /^[0-9A-Za-z.+-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}]/u;
// eslint-disable-next-line no-control-regex
const CONTROL_RE_ALL = /[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}]/gu;
// eslint-disable-next-line no-control-regex
const DESCRIPTION_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u{2028}\u{2029}]/u;

export interface ProductAction {
  name: string;
  /** Defaults to name when absent. */
  title: string;
  description: string;
  writes: boolean;
  /** Resolved: default 120000. */
  timeout_ms: number;
  input_schema: JsonSchema;
  output_schema?: JsonSchema;
  /** Keywords chroma-ae does not check (the product does), from checkInputSchema notes. */
  schema_notes: string[];
}

export interface ProductManifest {
  schema: 1;
  product: string;
  name: string;
  version: string;
  panel_extension_id: string;
  actions: ProductAction[];
}

export type ManifestCheck =
  | { ok: true; manifest: ProductManifest; warnings: string[] }
  | { ok: false; problems: string[]; product?: string; version?: string };

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function get(o: Record<string, unknown>, k: string): unknown {
  return has(o, k) ? o[k] : undefined;
}

function show(s: string, max = 40): string {
  // eslint-disable-next-line no-control-regex
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}]/gu, "?");
  return JSON.stringify(clean.length > max ? clean.slice(0, max) + "..." : clean);
}

/** Depth and node count of an untrusted value, iteratively (no recursion, cycles are cut by the node cap). */
function exceedsBounds(root: unknown, maxDepth: number, maxNodes: number): "depth" | "nodes" | null {
  const stack: Array<{ v: unknown; d: number }> = [{ v: root, d: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const { v, d } = stack.pop() as { v: unknown; d: number };
    nodes += 1;
    if (nodes > maxNodes) return "nodes";
    if (typeof v !== "object" || v === null) continue;
    if (d >= maxDepth) {
      // a container at the depth limit may hold only primitives
      const kids = Array.isArray(v) ? v : Object.keys(v).map((k) => (v as Record<string, unknown>)[k]);
      if (kids.some((k) => typeof k === "object" && k !== null)) return "depth";
      nodes += kids.length;
      if (nodes > maxNodes) return "nodes";
      continue;
    }
    if (Array.isArray(v)) {
      for (const k of v) stack.push({ v: k, d: d + 1 });
    } else {
      for (const key of Object.keys(v)) stack.push({ v: (v as Record<string, unknown>)[key], d: d + 1 });
    }
  }
  return null;
}

/** JSON text -> check. Strips one leading UTF-8 BOM. A JSON syntax error is a problem, never a throw. */
export function parseManifestText(text: string): ManifestCheck {
  try {
    if (typeof text !== "string") return { ok: false, problems: ["actions.json could not be read as text"] };
    let src = text;
    if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
    if (src.length > MANIFEST_MAX_BYTES) {
      return { ok: false, problems: [`actions.json is larger than ${MANIFEST_MAX_BYTES} bytes`] };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(src);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, problems: [`actions.json is not valid JSON: ${show(msg, 200).slice(1, -1)}`] };
    }
    return validateManifest(raw);
  } catch {
    return { ok: false, problems: ["actions.json could not be checked"] };
  }
}

/** Never throws. Collects every problem (cap 50). Any problem rejects the whole manifest. */
export function validateManifest(raw: unknown): ManifestCheck {
  const problems: string[] = [];
  const warnings: string[] = [];
  const add = (msg: string): void => {
    if (problems.length < MAX_PROBLEMS) problems.push(msg);
  };
  let product: string | undefined;
  let version: string | undefined;
  try {
    if (!isPlainObject(raw)) {
      return { ok: false, problems: ["the manifest must be a JSON object"] };
    }

    // schema
    const schema = get(raw, "schema");
    if (typeof schema === "number" && Number.isInteger(schema) && schema > MANIFEST_SCHEMA_VERSION) {
      add(`schema: made for a newer contract (schema ${schema}); this chroma-ae speaks schema ${MANIFEST_SCHEMA_VERSION}`);
    } else if (schema !== MANIFEST_SCHEMA_VERSION) {
      add(`schema must be the number ${MANIFEST_SCHEMA_VERSION}`);
    }

    // product
    const p = get(raw, "product");
    if (typeof p === "string" && p.length <= 80) product = p.replace(CONTROL_RE_ALL, "?");
    if (typeof p !== "string" || p.length > PRODUCT_NAME_MAX || !PRODUCT_NAME_RE.test(p)) {
      add("product must be 1-40 characters: a lowercase letter, then lowercase letters and digits, with single underscores between words");
    }

    // version
    const ver = get(raw, "version");
    if (typeof ver === "string" && ver.length <= 80) version = ver.replace(CONTROL_RE_ALL, "?");
    if (typeof ver !== "string" || ver.length < 1 || ver.length > 40 || !VERSION_RE.test(ver)) {
      add("version must be a string of 1-40 characters: letters, digits, dots, plus and hyphen");
    }

    // name
    const nm = get(raw, "name");
    if (typeof nm !== "string" || nm.length < 1 || nm.length > 80 || CONTROL_RE.test(nm)) {
      add("name must be a string of 1-80 characters with no control characters");
    }

    // panel_extension_id
    const pid = get(raw, "panel_extension_id");
    if (typeof pid !== "string" || !EXTENSION_ID_RE.test(pid)) {
      add("panel_extension_id must be an extension id: 1-128 characters of letters, digits, dot, underscore or hyphen");
    }

    // actions
    const acts = get(raw, "actions");
    const actions: ProductAction[] = [];
    if (!Array.isArray(acts)) {
      add("actions must be an array");
    } else {
      if (acts.length > MAX_ACTIONS) add(`actions has ${acts.length} entries (max ${MAX_ACTIONS})`);
      if (acts.length === 0) warnings.push("the manifest lists no actions");
      const seen = new Map<string, number>();
      const count = Math.min(acts.length, MAX_ACTIONS);
      for (let i = 0; i < count; i++) {
        const a: unknown = acts[i];
        const at = `actions[${i}]`;
        if (!isPlainObject(a)) {
          add(`${at} must be an object`);
          continue;
        }
        const before = problems.length;

        const an = get(a, "name");
        if (typeof an !== "string" || !ACTION_NAME_RE.test(an)) {
          add(`${at}.name must be 1-64 characters: a lowercase letter, then lowercase letters, digits or underscores`);
        } else if (seen.has(an)) {
          add(`${at}.name ${show(an)} duplicates actions[${seen.get(an)}].name`);
        } else {
          seen.set(an, i);
        }

        const title = get(a, "title");
        if (title !== undefined && (typeof title !== "string" || title.length < 1 || title.length > 120 || CONTROL_RE.test(title))) {
          add(`${at}.title must be a string of 1-120 characters with no control characters`);
        }

        const desc = get(a, "description");
        if (typeof desc !== "string" || desc.length < 1 || desc.length > 1024) {
          add(`${at}.description must be a string of 1-1024 characters`);
        } else if (DESCRIPTION_CONTROL_RE.test(desc)) {
          add(`${at}.description must not contain control characters (other than line breaks and tab)`);
        }

        const writes = get(a, "writes");
        if (typeof writes !== "boolean") {
          add(`${at}.writes must be true or false (it says whether the action changes the project)`);
        }

        const to = get(a, "timeout_ms");
        if (to !== undefined && (typeof to !== "number" || !Number.isInteger(to) || to < MIN_ACTION_TIMEOUT_MS || to > MAX_ACTION_TIMEOUT_MS)) {
          add(`${at}.timeout_ms must be an integer from ${MIN_ACTION_TIMEOUT_MS} to ${MAX_ACTION_TIMEOUT_MS}`);
        }

        let notes: string[] = [];
        const ins = get(a, "input_schema");
        if (ins === undefined) {
          add(`${at}.input_schema is required`);
        } else {
          // Unchecked keywords (default, examples, $defs, ...) are never descended into by checkInputSchema,
          // so the whole schema gets a generous bound: far above any real schema, far below a stack overflow.
          const inBound = exceedsBounds(ins, INPUT_SCHEMA_MAX_DEPTH, INPUT_SCHEMA_MAX_VALUES);
          if (inBound === "depth") add(`${at}.input_schema is nested deeper than ${INPUT_SCHEMA_MAX_DEPTH} levels`);
          else if (inBound === "nodes") add(`${at}.input_schema has more than ${INPUT_SCHEMA_MAX_VALUES} values`);
          else {
            const chk = checkInputSchema(ins, `${at}.input_schema`);
            for (const m of chk.problems) add(m);
            notes = chk.notes;
          }
        }

        let outputSchema: JsonSchema | undefined;
        const outs = get(a, "output_schema");
        if (outs !== undefined) {
          if (!isPlainObject(outs)) {
            add(`${at}.output_schema must be an object`);
          } else {
            const bound = exceedsBounds(outs, SCHEMA_MAX_DEPTH, SCHEMA_MAX_NODES);
            if (bound === "depth") add(`${at}.output_schema is nested deeper than ${SCHEMA_MAX_DEPTH} levels`);
            else if (bound === "nodes") add(`${at}.output_schema has more than ${SCHEMA_MAX_NODES} nodes`);
            else outputSchema = outs;
          }
        }

        if (problems.length === before) {
          const action: ProductAction = {
            name: an as string,
            title: typeof title === "string" ? title : (an as string),
            description: desc as string,
            writes: writes as boolean,
            timeout_ms: typeof to === "number" ? to : DEFAULT_ACTION_TIMEOUT_MS,
            input_schema: ins as JsonSchema,
            schema_notes: notes.slice(0, MAX_WARNINGS),
          };
          if (outputSchema) action.output_schema = outputSchema;
          actions.push(action);
        }
      }
    }

    if (problems.length > 0) {
      const out: ManifestCheck = { ok: false, problems };
      if (product !== undefined) out.product = product;
      if (version !== undefined) out.version = version;
      return out;
    }
    return {
      ok: true,
      manifest: {
        schema: 1,
        product: p as string,
        name: nm as string,
        version: ver as string,
        panel_extension_id: pid as string,
        actions,
      },
      warnings: warnings.slice(0, MAX_WARNINGS),
    };
  } catch {
    problems.push("the manifest could not be checked");
    const out: ManifestCheck = { ok: false, problems: problems.slice(0, MAX_PROBLEMS) };
    if (product !== undefined) out.product = product;
    if (version !== undefined) out.version = version;
    return out;
  }
}

// ---------------------------------------------------------------------------------------------
// Versions and skill names

function cmpNumericStrings(a: string, b: string): number {
  const x = a.replace(/^0+(?=\d)/, "");
  const y = b.replace(/^0+(?=\d)/, "");
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
}

function cmpPart(a: string, b: string): number {
  const an = /^[0-9]+$/.test(a);
  const bn = /^[0-9]+$/.test(b);
  if (an && bn) return cmpNumericStrings(a, b);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Dotted numeric compare: "2.10.0" > "2.9.1"; missing parts are 0; a pre-release ("2.2.0-beta.1") sorts before its release; non-numeric parts compare as strings. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string): { core: string[]; pre: string[] | null } => {
    const noBuild = String(v).split("+")[0];
    const dash = noBuild.indexOf("-");
    const coreText = dash < 0 ? noBuild : noBuild.slice(0, dash);
    const preText = dash < 0 ? null : noBuild.slice(dash + 1);
    return { core: coreText === "" ? [] : coreText.split("."), pre: preText === null ? null : preText.split(".") };
  };
  const va = split(a);
  const vb = split(b);
  const n = Math.max(va.core.length, vb.core.length);
  for (let i = 0; i < n; i++) {
    const c = cmpPart(va.core[i] ?? "0", vb.core[i] ?? "0");
    if (c !== 0) return c;
  }
  if (va.pre === null && vb.pre === null) return 0;
  if (va.pre === null) return 1;
  if (vb.pre === null) return -1;
  const m = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < m; i++) {
    const x = va.pre[i];
    const y = vb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^[0-9]+$/.test(x);
    const yn = /^[0-9]+$/.test(y);
    let c: number;
    if (xn && yn) c = cmpNumericStrings(x, y);
    else if (xn) c = -1;
    else if (yn) c = 1;
    else c = x < y ? -1 : x > y ? 1 : 0;
    if (c !== 0) return c;
  }
  return 0;
}

/** "fake_gulp" -> "fake-gulp". */
export function skillPrefixOf(product: string): string {
  return String(product).replace(/_/g, "-");
}

/** True when `skill` is the prefix or starts with prefix + "-". */
export function skillNameFitsProduct(skill: string, product: string): boolean {
  if (typeof skill !== "string" || typeof product !== "string") return false;
  const prefix = skillPrefixOf(product);
  if (prefix === "") return false;
  return skill === prefix || skill.startsWith(prefix + "-");
}
