import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// TB-31: a link in a security email carries `<row id>.<secret>`. The row is a
// `verification` row found by its primary key; it keeps only sha256 of the
// secret. Used by the passkey alert (R-6) and the email change (R-4).

export const sha256Hex = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/** A new secret (32 random bytes) and the hash the row keeps. */
export function newLinkSecret(): { secret: string; hash: string } {
  const secret = randomBytes(32).toString("base64url");
  return { secret, hash: sha256Hex(secret) };
}

export const linkToken = (rowId: string, secret: string) =>
  `${rowId}.${secret}`;

// A row id is a cuid2, the secret is 32 bytes in base64url (43 characters).
const TOKEN_RE = /^([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]{43})$/;

/** The parts of a token, or null for anything else. */
export function parseLinkToken(
  token: string,
): { rowId: string; secret: string } | null {
  const match = TOKEN_RE.exec(token);
  if (!match) return null;
  const [, rowId = "", secret = ""] = match;
  return { rowId, secret };
}

/** True when the secret hashes to the stored hash; constant time. */
export function secretMatches(secret: string, storedHash: string): boolean {
  const given = Buffer.from(sha256Hex(secret), "hex");
  const stored = Buffer.from(storedHash, "hex");
  return given.length === stored.length && timingSafeEqual(given, stored);
}
