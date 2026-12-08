import type { TFunction } from "i18next";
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

// Refusals a person meets outside the card form, in words they can act on.
const REFUSAL_WORDS = {
  // TB-45 rule 1: a permanent question does not change status (409).
  permanent: "tasks:card.permanence.errors.permanent",
} as const;

/** The words for a known forest refusal, or undefined for any other error. */
export function refusalWords(error: unknown, t: TFunction): string | undefined {
  const code = forestRefusal(error)?.code;
  // Own keys only: a code "constructor" or "toString" names nothing.
  return code && Object.hasOwn(REFUSAL_WORDS, code)
    ? t(REFUSAL_WORDS[code as keyof typeof REFUSAL_WORDS])
    : undefined;
}
