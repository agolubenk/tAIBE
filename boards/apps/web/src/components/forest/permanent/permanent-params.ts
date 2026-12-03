// The params of a category come as an open record (TB-45, masked for a token
// caller); the tab reads only the fields its lane shows and skips the rest.

type Params = Record<string, unknown> | null;

function at(params: Params, path: string[]): unknown {
  let value: unknown = params;
  for (const key of path) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** A text field, or undefined when it is missing or not a non-empty string. */
export function paramText(params: Params, ...path: string[]) {
  const value = at(params, path);
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** A number field, or undefined when it is missing or not a finite number. */
export function paramNumber(params: Params, ...path: string[]) {
  const value = at(params, path);
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}
