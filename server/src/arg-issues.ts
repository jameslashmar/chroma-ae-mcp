/**
 * server/src/arg-issues.ts
 *
 * The argument problems an "Invalid arguments" message lists, from zod's issues. zod 4 still runs a size check
 * (min, max, length, nonempty) on a value of the wrong type that has a length: an array argument given a string
 * gets "expected array, received string" and then "Too big: expected string to have exactly 3 characters", which
 * tells an agent that a string of the right length would do (zod 3 gave the type error alone). A size issue at a
 * path whose type is already wrong says nothing true, so it is left out.
 */

/** What the formatter reads of a zod issue. */
export interface ArgIssue {
  path: PropertyKey[];
  code: string;
  message: string;
}

const pathKey = (p: PropertyKey[]): string => p.map(String).join("\u0000");

/** The issues worth reporting: a too_big or too_small issue at a path that also has an invalid_type one is dropped. */
export function argIssues<T extends ArgIssue>(issues: readonly T[]): T[] {
  const wrongType = new Set(issues.filter((i) => i.code === "invalid_type").map((i) => pathKey(i.path)));
  return issues.filter((i) => !((i.code === "too_big" || i.code === "too_small") && wrongType.has(pathKey(i.path))));
}

/** "path: message; path: message" for an Invalid arguments message (an empty path is <root>). */
export function formatArgIssues(issues: readonly ArgIssue[]): string {
  return argIssues(issues)
    .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
    .join("; ");
}
