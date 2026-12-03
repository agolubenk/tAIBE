import { HttpError } from "./http-error";

// A forest refusal (api `forest/forest-error.ts`) puts its machine code at the
// start of the message, "<code>: <text>"; `body.code` holds only the generic
// code of the status (FORBIDDEN, CONFLICT, BAD_REQUEST).
const PREFIX = /^([a-z][a-z_]*): ([\s\S]*)$/;

export type ForestRefusal = { code: string; reason: string };

/** The forest code of a refused request and its text without the code. */
export function forestRefusal(error: unknown): ForestRefusal | null {
  if (!(error instanceof HttpError)) return null;
  const match = PREFIX.exec(error.message);
  if (match) return { code: match[1], reason: match[2] };
  return error.code ? { code: error.code, reason: error.message } : null;
}
