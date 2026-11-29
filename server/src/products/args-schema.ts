// Structure check of a product action's input_schema, and a validator for the arguments of a call,
// for a small JSON Schema subset. Pure (no fs, no network); it ships in the panel bundle and its input
// comes from a third-party extension folder, so it never throws, never trusts `obj[key]` on untrusted
// objects, guards depth and node counts, and never builds a RegExp from schema data.

export type JsonSchema = Record<string, unknown>;

export const SCHEMA_MAX_DEPTH = 16;
export const SCHEMA_MAX_NODES = 2000;
export const SCHEMA_ENUM_MAX = 200;

const MAX_SCHEMA_PROBLEMS = 50;
const MAX_SCHEMA_NOTES = 20;
const MAX_ARG_PROBLEMS = 20;
const MAX_VALUE_DEPTH = 32;
const MAX_VALUE_NODES = 200_000;

const TYPE_NAMES = ["string", "number", "integer", "boolean", "object", "array", "null"];

/** Keywords that are annotations only: accepted silently. */
const ANNOTATION_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$comment",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "format",
  "contentMediaType",
  "contentEncoding",
]);

/** Keywords this module understands (checked in the structure pass and by validateArgs). */
const SUPPORTED_KEYWORDS = new Set([
  "type",
  "enum",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "items",
  "properties",
  "required",
  "additionalProperties",
  "default",
  "description",
  "title",
]);

/** Keywords whose subschemas validateArgs does not evaluate: with one present, additionalProperties is not enforced. */
const UNCHECKED_APPLICATORS = [
  "patternProperties",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "$ref",
  "if",
  "then",
  "else",
  "dependentSchemas",
  "unevaluatedProperties",
  "propertyNames",
];

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A short, single-line, printable rendition of untrusted text for a message. */
function safeText(s: string, max = 60): string {
  // eslint-disable-next-line no-control-regex
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}]/gu, "?");
  return clean.length > max ? clean.slice(0, max) + "..." : clean;
}

function keyPath(base: string, key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && key.length <= 60 ? `${base}.${key}` : `${base}[${JSON.stringify(safeText(key))}]`;
}

// ---------------------------------------------------------------------------------------------
// Structure check

interface CheckState {
  problems: string[];
  notes: string[];
  nodes: number;
  stopped: boolean;
}

function addProblem(st: CheckState, msg: string): void {
  if (st.problems.length < MAX_SCHEMA_PROBLEMS) st.problems.push(msg);
}

function addNote(st: CheckState, msg: string): void {
  if (st.notes.length < MAX_SCHEMA_NOTES && !st.notes.includes(msg)) st.notes.push(msg);
}

function isEnumValue(v: unknown): boolean {
  return typeof v === "string" || typeof v === "boolean" || v === null || (typeof v === "number" && Number.isFinite(v));
}

function checkNode(node: unknown, path: string, depth: number, st: CheckState): void {
  if (st.stopped) return;
  if (depth > SCHEMA_MAX_DEPTH) {
    addProblem(st, `${path}: is nested deeper than ${SCHEMA_MAX_DEPTH} levels`);
    return;
  }
  st.nodes += 1;
  if (st.nodes > SCHEMA_MAX_NODES) {
    st.stopped = true;
    addProblem(st, `input schema has more than ${SCHEMA_MAX_NODES} nodes; stopped checking at ${path}`);
    return;
  }
  if (!isPlainObject(node)) {
    addProblem(st, `${path}: must be an object (a JSON schema)`);
    return;
  }
  for (const key of Object.keys(node)) {
    const val = node[key];
    switch (key) {
      case "type": {
        if (typeof val === "string") {
          if (!TYPE_NAMES.includes(val)) addProblem(st, `${path}.type: "${safeText(val)}" is not one of ${TYPE_NAMES.join(", ")}`);
        } else if (Array.isArray(val)) {
          if (val.length === 0) addProblem(st, `${path}.type: must not be an empty array`);
          else if (val.length > TYPE_NAMES.length || val.some((t) => typeof t !== "string" || !TYPE_NAMES.includes(t))) {
            addProblem(st, `${path}.type: must be a list of ${TYPE_NAMES.join(", ")}`);
          }
        } else {
          addProblem(st, `${path}.type: must be a string or a list of strings`);
        }
        break;
      }
      case "enum": {
        if (!Array.isArray(val) || val.length === 0) addProblem(st, `${path}.enum: must be a non-empty array`);
        else if (val.length > SCHEMA_ENUM_MAX) addProblem(st, `${path}.enum: has ${val.length} values (max ${SCHEMA_ENUM_MAX})`);
        else if (val.some((e) => !isEnumValue(e))) addProblem(st, `${path}.enum: every value must be a string, number, boolean or null`);
        break;
      }
      case "minimum":
      case "maximum":
      case "exclusiveMinimum":
      case "exclusiveMaximum": {
        if (typeof val !== "number" || !Number.isFinite(val)) {
          addProblem(
            st,
            typeof val === "boolean"
              ? `${path}.${key}: must be a finite number (the JSON Schema 2020-12 form); a boolean is the old draft-4 form`
              : `${path}.${key}: must be a finite number`
          );
        }
        break;
      }
      case "items": {
        if (Array.isArray(val)) addProblem(st, `${path}.items: must be one schema object, not an array`);
        else checkNode(val, `${path}.items`, depth + 1, st);
        break;
      }
      case "properties": {
        if (!isPlainObject(val)) {
          addProblem(st, `${path}.properties: must be an object of schemas`);
          break;
        }
        for (const pk of Object.keys(val)) {
          if (pk === "__proto__") {
            addProblem(st, `${path}.properties: the key "__proto__" is not allowed`);
            continue;
          }
          checkNode(val[pk], `${path}.properties.${safeText(pk)}`, depth + 1, st);
          if (st.stopped) break;
        }
        break;
      }
      case "required": {
        if (!Array.isArray(val) || val.some((r) => typeof r !== "string")) {
          addProblem(st, `${path}.required: must be an array of strings`);
        } else if (new Set(val as string[]).size !== val.length) {
          addProblem(st, `${path}.required: names must be unique`);
        }
        break;
      }
      case "additionalProperties": {
        if (typeof val !== "boolean") checkNode(val, `${path}.additionalProperties`, depth + 1, st);
        break;
      }
      case "description":
      case "title": {
        if (typeof val !== "string") addProblem(st, `${path}.${key}: must be a string`);
        break;
      }
      default: {
        if (SUPPORTED_KEYWORDS.has(key) || ANNOTATION_KEYWORDS.has(key)) break;
        addNote(st, `${path}: "${safeText(key)}" is not checked by chroma-ae; the product checks it`);
      }
    }
  }
}

/** Structure check of an action's input_schema. problems reject the manifest; notes are informational. Never throws. */
export function checkInputSchema(schema: unknown, path = "input_schema"): { problems: string[]; notes: string[] } {
  const st: CheckState = { problems: [], notes: [], nodes: 0, stopped: false };
  try {
    if (!isPlainObject(schema)) {
      addProblem(st, `${path}: must be an object (a JSON schema)`);
    } else {
      if (schema.type !== "object") addProblem(st, `${path}.type: the root must have type "object"`);
      checkNode(schema, path, 0, st);
    }
  } catch {
    addProblem(st, `${path}: could not be checked`);
  }
  return { problems: st.problems, notes: st.notes };
}

// ---------------------------------------------------------------------------------------------
// Argument validation

interface ValState {
  problems: string[];
  nodes: number;
  full: boolean;
}

function report(st: ValState, msg: string): void {
  if (st.problems.length < MAX_ARG_PROBLEMS) st.problems.push(msg);
  if (st.problems.length >= MAX_ARG_PROBLEMS) st.full = true;
}

function describeValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(safeText(v, 40));
  if (typeof v === "number") return Number.isNaN(v) ? "NaN" : String(v);
  if (typeof v === "boolean" || v === null) return String(v);
  if (Array.isArray(v)) return "an array";
  if (typeof v === "object") return "an object";
  return typeof v;
}

function describeType(t: string): string {
  switch (t) {
    case "integer":
      return "an integer";
    case "array":
      return "an array";
    case "object":
      return "an object";
    case "null":
      return "null";
    default:
      return `a ${t}`;
  }
}

function matchesType(t: string, v: unknown): boolean {
  switch (t) {
    case "string":
      return typeof v === "string";
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "integer":
      return typeof v === "number" && Number.isInteger(v);
    case "boolean":
      return typeof v === "boolean";
    case "object":
      return isPlainObject(v);
    case "array":
      return Array.isArray(v);
    case "null":
      return v === null;
    default:
      return true; // an unknown type name was rejected by checkInputSchema; do not block here
  }
}

function describeEnum(list: unknown[]): string {
  const shown = list.slice(0, 20).map((e) => (typeof e === "string" ? JSON.stringify(safeText(e, 40)) : String(e)));
  return shown.join(", ") + (list.length > 20 ? ", ..." : "");
}

function validateNode(schema: unknown, v: unknown, p: string, depth: number, st: ValState): void {
  if (st.full) return;
  if (!isPlainObject(schema)) return;
  st.nodes += 1;
  if (st.nodes > MAX_VALUE_NODES) {
    st.full = true;
    report(st, `${p}: the arguments are too large to check`);
    return;
  }
  if (depth > MAX_VALUE_DEPTH) {
    report(st, `${p}: is nested too deeply to check`);
    return;
  }

  // type
  const t = schema.type;
  const types: string[] =
    typeof t === "string" ? [t] : Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : [];
  if (types.length > 0 && !types.some((x) => matchesType(x, v))) {
    const expected = types.map(describeType).join(" or ");
    report(st, `${p}: must be ${expected} (got ${describeValue(v)})`);
    return;
  }

  // a number must be finite whatever the schema says
  if (typeof v === "number" && !Number.isFinite(v)) {
    report(st, `${p}: must be a finite number (got ${describeValue(v)})`);
    return;
  }

  // enum
  const e = schema.enum;
  if (Array.isArray(e) && e.length > 0 && !e.some((x) => x === v)) {
    report(st, `${p}: must be one of ${describeEnum(e)} (got ${describeValue(v)})`);
    return;
  }

  // numeric bounds
  if (typeof v === "number") {
    const mn = schema.minimum;
    const mx = schema.maximum;
    const emn = schema.exclusiveMinimum;
    const emx = schema.exclusiveMaximum;
    if (typeof mn === "number" && Number.isFinite(mn) && v < mn) report(st, `${p}: must be at least ${mn} (got ${v})`);
    if (typeof mx === "number" && Number.isFinite(mx) && v > mx) report(st, `${p}: must be at most ${mx} (got ${v})`);
    if (typeof emn === "number" && Number.isFinite(emn) && v <= emn) report(st, `${p}: must be greater than ${emn} (got ${v})`);
    if (typeof emx === "number" && Number.isFinite(emx) && v >= emx) report(st, `${p}: must be less than ${emx} (got ${v})`);
  }

  // objects
  if (isPlainObject(v)) {
    const props = isPlainObject(schema.properties) ? schema.properties : null;
    const req = schema.required;
    if (Array.isArray(req)) {
      for (const k of req) {
        if (st.full) return;
        if (typeof k === "string" && !has(v, k)) report(st, `${keyPath(p, k)}: is required`);
      }
    }
    if (props) {
      for (const k of Object.keys(props)) {
        if (st.full) return;
        if (has(v, k)) validateNode(props[k], v[k], keyPath(p, k), depth + 1, st);
      }
    }
    const ap = schema.additionalProperties;
    // An unchecked applicator may declare properties we cannot see: under-check rather than refuse valid arguments.
    const apUnsafe = UNCHECKED_APPLICATORS.some((k) => has(schema, k));
    if (!apUnsafe && (ap === false || isPlainObject(ap))) {
      for (const k of Object.keys(v)) {
        if (st.full) return;
        if (props && has(props, k)) continue;
        if (ap === false) report(st, `${keyPath(p, k)}: is not allowed (additionalProperties is false)`);
        else validateNode(ap, v[k], keyPath(p, k), depth + 1, st);
      }
    }
  }

  // arrays
  // With prefixItems (2020-12) `items` covers only the items after the prefix, and `contains` is not evaluated: skip `items`.
  if (Array.isArray(v) && isPlainObject(schema.items) && !has(schema, "prefixItems") && !has(schema, "contains")) {
    for (let i = 0; i < v.length; i++) {
      if (st.full) return;
      validateNode(schema.items, v[i], `${p}[${i}]`, depth + 1, st);
    }
  }
}

/** Problems with `value` against `schema` (at most 20), as "args.folder: must be a string". Empty = valid. Never applies defaults. Never throws. */
export function validateArgs(schema: JsonSchema, value: unknown, root = "args"): string[] {
  const st: ValState = { problems: [], nodes: 0, full: false };
  try {
    validateNode(schema, value, root, 0, st);
  } catch {
    report(st, `${root}: could not be checked`);
  }
  return st.problems;
}
