import { z } from "zod";

/**
 * The schema a value is checked against once its wrappers are taken off. Zod 4 has no ZodEffects: a refine stays on
 * its schema, a transform is a pipe from the schema into a ZodTransform, and a preprocess is a pipe from a
 * ZodTransform into the schema. The side that is a schema is the one a client fills in.
 */
function pipeSide(p: z.ZodPipe): z.ZodTypeAny {
  const inner = p.def.in as z.ZodTypeAny;
  return (inner instanceof z.ZodTransform ? p.def.out : inner) as z.ZodTypeAny;
}

/** The schema under any transforms and preprocesses (pipes); refinements need no unwrapping in Zod 4. */
export function schemaUnderPipes(schema: z.ZodTypeAny): z.ZodTypeAny {
  let s = schema;
  for (let i = 0; i < 10 && s instanceof z.ZodPipe; i++) s = pipeSide(s);
  return s;
}

/**
 * Converts a Zod schema into a JSON Schema object suitable for MCP `ListTools`.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny): {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
} {
  let current: z.ZodTypeAny = schema;
  while (current instanceof z.ZodPipe || current instanceof z.ZodDefault || current instanceof z.ZodOptional) {
    if (current instanceof z.ZodPipe) {
      current = pipeSide(current);
    } else {
      current = current.def.innerType as z.ZodTypeAny;
    }
  }

  if (!(current instanceof z.ZodObject)) {
    return { type: "object", properties: {} };
  }

  const shape = current.shape as Record<string, z.ZodTypeAny>;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const [key, fieldSchema] of Object.entries(shape)) {
    const { propSchema, isOptional } = convertFieldSchema(fieldSchema);
    properties[key] = propSchema;
    if (!isOptional) {
      required.push(key);
    }
  }

  const out: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  } = {
    type: "object",
    properties,
  };
  if (required.length > 0) {
    out.required = required;
  }
  return out;
}

export function convertFieldSchema(schema: z.ZodTypeAny): {
  propSchema: Record<string, unknown>;
  isOptional: boolean;
} {
  let isOptional = false;
  let current: z.ZodTypeAny = schema;
  let description: string | undefined = current.description;

  while (current instanceof z.ZodOptional || current instanceof z.ZodDefault || current instanceof z.ZodPipe) {
    if (!description && current.description) {
      description = current.description;
    }
    if (current instanceof z.ZodOptional || current instanceof z.ZodDefault) {
      isOptional = true;
      current = current.def.innerType as z.ZodTypeAny;
    } else {
      current = pipeSide(current);
    }
  }

  if (!description && current.description) {
    description = current.description;
  }

  let propSchema: Record<string, unknown> = {};

  if (current instanceof z.ZodString) {
    propSchema = { type: "string" };
  } else if (current instanceof z.ZodNumber) {
    propSchema = { type: "number" };
  } else if (current instanceof z.ZodBoolean) {
    propSchema = { type: "boolean" };
  } else if (current instanceof z.ZodEnum) {
    propSchema = { type: "string", enum: [...current.options] };
  } else if (current instanceof z.ZodArray) {
    const elem = convertFieldSchema(current.element as z.ZodTypeAny);
    propSchema = { type: "array", items: elem.propSchema };
  } else if (current instanceof z.ZodObject) {
    propSchema = zodToJsonSchema(current);
  } else {
    propSchema = {};
  }

  if (description) {
    propSchema.description = description;
  }

  return { propSchema, isOptional };
}
