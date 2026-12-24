import type { TFunction } from "i18next";
import { HttpError } from "./http-error";

// A forest refusal (api `forest/forest-error.ts`) carries its machine code in
// `body.reason` (TB-304); `body.code` holds only the generic code of the
// status (FORBIDDEN, CONFLICT, BAD_REQUEST).
export type ForestRefusal = { code: string; reason: string };

/** The forest code of a refused request and its text without the code. */
export function forestRefusal(error: unknown): ForestRefusal | null {
  if (!(error instanceof HttpError)) return null;
  const code = error.reason ?? error.code;
  if (!code) return null;
  const prefix = `${code}: `;
  const reason = error.message.startsWith(prefix)
    ? error.message.slice(prefix.length)
    : error.message;
  return { code, reason };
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
