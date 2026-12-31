import {
  hasRedactionMarker,
  type RestoreResult,
  redactDeep,
  restoreRedacted,
} from "@kaneo/redact/restore";
import type { Context } from "hono";
import { ApiError } from "../errors/api-error";

// TB-143: free text reaches a model through a caller with a token (API key,
// agent key, MCP bearer session). The web app uses a cookie session, sends
// no token and keeps seeing the real text: it edits that same text. The
// test is the one resolveForestActor uses to tell an agent from a person.
export function isTokenCaller(c: Context): boolean {
  return (
    Boolean(c.get("apiKey")) ||
    Boolean(c.req.header("authorization")) ||
    Boolean(c.req.header("x-api-key"))
  );
}

/** For a caller with a token, every string of the response goes through redact. */
export function maskForTokenCaller<T>(c: Context, value: T): T {
  return isTokenCaller(c) ? redactDeep(value) : value;
}

/** A list page: the cursor of the next page, or null on the last page. */
type CursorPage = { nextCursor: string | null };

/**
 * A page for a caller with a token: every string in the mask, except the
 * cursor. The cursor is base64url of a time and a row id, so it holds no
 * text; but redact reads its 66 characters as a base64 secret, and a masked
 * cursor makes the next page fail with 400 (TB-204).
 */
export function maskPageForTokenCaller<T extends CursorPage>(
  c: Context,
  page: T,
): T {
  if (!isTokenCaller(c)) return page;
  return { ...redactDeep(page), nextCursor: page.nextCursor };
}

/**
 * A line packet: every string in the mask, except the section hashes and the
 * fingerprint. They are sha256 hex; redact takes a hash that starts with
 * digits for a phone, and a masked fingerprint never matches on ack, so the
 * line stays stale until a section changes (TB-344).
 */
export function maskLinePacketForTokenCaller<
  T extends { sections?: unknown; fingerprint: string },
>(c: Context, packet: T): T {
  if (!isTokenCaller(c)) return packet;
  return {
    ...redactDeep(packet),
    fingerprint: packet.fingerprint,
    ...(packet.sections === undefined ? {} : { sections: packet.sections }),
  };
}

const KEEP_BLOCKS =
  "Send each block (paragraph) with a [REDACTED:…] marker back exactly as you read it and edit the other blocks; a person removes a secret in the web app.";

function mismatchMessage(result: Exclude<RestoreResult, { ok: true }>): string {
  if (result.reason === "count") {
    return `The text has ${result.received} [REDACTED:${result.kind}] markers; the stored text has ${result.expected} values of that kind. ${KEEP_BLOCKS}`;
  }
  if (result.reason === "size") {
    return `A text with [REDACTED:…] markers may be at most ${result.max} characters long. Shorten it, or ask a person to edit it in the web app.`;
  }
  if (result.reason === "context") {
    return `The text above a block with a [REDACTED:…] marker changed and holds raw HTML, a code fence or $$. Keep that text as you read it or remove them. ${KEEP_BLOCKS}`;
  }
  if (result.reason === "ambiguous") {
    return `Equal blocks with [REDACTED:…] markers stand for different values, so they keep their places: keep the text above them as you read it. ${KEEP_BLOCKS}`;
  }
  if (result.reason === "mask") {
    return `With the stored values put back, the text would no longer hide them: a marker's block or the text that labels its value (such as "password:") changed. Keep it as you read it. ${KEEP_BLOCKS}`;
  }
  return `A block with a [REDACTED:…] marker differs from the stored text, or a marker moved. ${KEEP_BLOCKS}`;
}

/**
 * A caller with a token writes back text it read masked: the markers get
 * the stored values back. The write is refused (409) if a kind has a
 * different number of markers than stored values, if a block with a marker
 * changed (a moved marker could put the secret into a URL), or if changed
 * text above such a block holds raw HTML, a code fence or `$$`.
 */
export async function restoreForTokenCaller(
  c: Context,
  incoming: string,
  loadStored: () => Promise<string | null | undefined>,
): Promise<string> {
  if (!isTokenCaller(c) || !hasRedactionMarker(incoming)) return incoming;
  const result = restoreRedacted((await loadStored()) ?? "", incoming);
  if (result.ok) return result.text;
  throw new ApiError(409, {
    code: "REDACTED_MARKERS_MISMATCH",
    message: mismatchMessage(result),
  });
}

/**
 * TB-144: a list of values (dropdown options) a caller with a token read
 * masked. Each value with a marker gets back the first unused stored value
 * it restores against, so equal markers keep the stored order. The write is
 * refused (409) if a value with a marker matches no stored value.
 */
export async function restoreEachForTokenCaller(
  c: Context,
  incoming: readonly string[],
  loadStored: () => Promise<readonly string[]>,
): Promise<string[]> {
  if (!isTokenCaller(c) || !incoming.some((value) => hasRedactionMarker(value)))
    return [...incoming];
  const unused = [...(await loadStored())];
  return incoming.map((value) => {
    if (!hasRedactionMarker(value)) return value;
    for (const [index, stored] of unused.entries()) {
      const result = restoreRedacted(stored, value);
      if (result.ok) {
        unused.splice(index, 1);
        return result.text;
      }
    }
    throw new ApiError(409, {
      code: "REDACTED_MARKERS_MISMATCH",
      message: `"${value}" matches no stored value. Send each value with a [REDACTED:…] marker back exactly as you read it; a person changes it in the web app.`,
    });
  });
}

/**
 * TB-144: a new value (a label name, a link URL) has no stored value for a
 * marker to stand for. A caller with a token that sends a marker in it is
 * refused (409), so a marker is never stored in place of a secret.
 */
export function refuseMarkerForTokenCaller(
  c: Context,
  incoming: string | undefined,
  hint: string,
): void {
  if (!incoming || !isTokenCaller(c) || !hasRedactionMarker(incoming)) return;
  throw new ApiError(409, {
    code: "REDACTED_MARKERS_MISMATCH",
    message: `A new value has no stored value for a [REDACTED:…] marker. ${hint}`,
  });
}
