import { EMAIL_CHANGE_TTL_HOURS } from "@kaneo/permissions";
import { and, eq, like, sql } from "drizzle-orm";
import * as z from "zod";
import db, { schema } from "../database";
import { parseLinkToken, secretMatches } from "../utils/link-token";

// TB-31 R-4: the email change lives in `verification` rows (no new table).
// The partial unique index `verification_tb_email_unique` (migration 0088)
// keeps one row per identifier for all three kinds below.
const table = schema.verificationTable;
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const REQUEST = "tb-email-change:";
export const requestId = (userId: string) => `${REQUEST}${userId}`;
export const reserveId = (email: string) => `tb-email-reserve:${email}`;
export const rateId = (userId: string) => `tb-email-rate:${userId}`;

export const TTL_MS = EMAIL_CHANGE_TTL_HOURS * 60 * 60 * 1000;

const hash = z.string().regex(/^[0-9a-f]{64}$/);

export const RequestValue = z.object({
  newEmail: z.string().min(3),
  step: z.enum(["new", "old"]),
  newTokenHash: hash,
  oldTokenHash: hash.nullable(),
  initiatorSessionId: z.string().min(1),
  locale: z.string().nullable(),
  startedAt: z.iso.datetime(),
});
export type RequestValue = z.infer<typeof RequestValue>;

export type Request = {
  rowId: string;
  userId: string;
  value: RequestValue;
  // The stored text: a step change updates only the row it read.
  raw: string;
  expiresAt: Date;
};

/**
 * Every write to a user's request takes this lock first, then the address
 * locks (`lockEmails`). The admin change (R-9) takes them in the same order.
 */
export function lockUser(tx: Tx, userId: string) {
  return tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`tb-email-user:${userId}`}, 0))`,
  );
}

/** Address locks in string order, so two transactions never cross. */
export async function lockEmails(tx: Tx, emails: readonly string[]) {
  for (const email of [...new Set(emails)].sort()) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`tb-email:${email}`}, 0))`,
    );
  }
}

function parseRequest(row: {
  id: string;
  identifier: string;
  value: string;
  expiresAt: Date;
}): Request | null {
  if (!row.identifier.startsWith(REQUEST)) return null;
  let value: RequestValue;
  try {
    value = RequestValue.parse(JSON.parse(row.value));
  } catch {
    return null;
  }
  return {
    rowId: row.id,
    userId: row.identifier.slice(REQUEST.length),
    value,
    raw: row.value,
    expiresAt: row.expiresAt,
  };
}

const columns = {
  id: table.id,
  identifier: table.identifier,
  value: table.value,
  expiresAt: table.expiresAt,
};

/** The user's live request, or null (none, broken or expired). */
export async function liveRequest(
  tx: Tx | typeof db,
  userId: string,
): Promise<Request | null> {
  const [row] = await tx
    .select(columns)
    .from(table)
    .where(eq(table.identifier, requestId(userId)))
    .limit(1);
  if (!row || row.expiresAt <= new Date()) return null;
  return parseRequest(row);
}

/**
 * The live request a link token points at, when the token is of the current
 * step; else null. A wrong, used, replaced, old-step or expired link looks
 * the same. Call it again under `lockUser` before a change.
 */
export async function requestByToken(
  tx: Tx | typeof db,
  token: string,
): Promise<Request | null> {
  const parts = parseLinkToken(token);
  if (!parts) return null;
  const [row] = await tx
    .select(columns)
    .from(table)
    .where(
      and(eq(table.id, parts.rowId), like(table.identifier, `${REQUEST}%`)),
    )
    .limit(1);
  if (!row || row.expiresAt <= new Date()) return null;
  const request = parseRequest(row);
  if (!request) return null;
  const stepHash =
    request.value.step === "new"
      ? request.value.newTokenHash
      : request.value.oldTokenHash;
  if (!stepHash || !secretMatches(parts.secret, stepHash)) return null;
  return request;
}

/** Writes the request row and its address reserve; returns the row id. */
export async function insertRequest(
  tx: Tx,
  userId: string,
  value: RequestValue,
): Promise<string> {
  const expiresAt = new Date(Date.parse(value.startedAt) + TTL_MS);
  const [row] = await tx
    .insert(table)
    .values({
      identifier: requestId(userId),
      value: JSON.stringify(value),
      expiresAt,
    })
    .returning({ id: table.id });
  await tx.insert(table).values({
    identifier: reserveId(value.newEmail),
    value: userId,
    expiresAt,
  });
  if (!row) throw new Error("The email change row was not written.");
  return row.id;
}

/**
 * Changes a request only if it still holds what was read (`raw`): a step
 * moves once. False — someone changed it first, the link is not valid.
 */
export async function updateRequest(
  tx: Tx,
  request: Request,
  value: RequestValue,
): Promise<boolean> {
  const updated = await tx
    .update(table)
    .set({ value: JSON.stringify(value) })
    .where(and(eq(table.id, request.rowId), eq(table.value, request.raw)))
    .returning({ id: table.id });
  return updated.length === 1;
}

/**
 * Removes the user's request row (live or expired) and the reserve of its
 * address, when the reserve is this user's. Call under `lockUser` and the
 * address lock.
 */
export async function deleteRequest(
  tx: Tx,
  userId: string,
  newEmail: string | null,
) {
  await tx.delete(table).where(eq(table.identifier, requestId(userId)));
  if (newEmail === null) return;
  await tx
    .delete(table)
    .where(
      and(eq(table.identifier, reserveId(newEmail)), eq(table.value, userId)),
    );
}

/**
 * Password reset links of the user stop working: they went to an address
 * that is no longer the account's (R-4 step 3, R-9).
 */
export async function deleteResetTokens(tx: Tx, userId: string) {
  await tx
    .delete(table)
    .where(
      and(like(table.identifier, "reset-password:%"), eq(table.value, userId)),
    );
}

/** The address of the user's request row, live or expired, or null. */
export async function requestEmail(
  tx: Tx,
  userId: string,
): Promise<string | null> {
  const [row] = await tx
    .select(columns)
    .from(table)
    .where(eq(table.identifier, requestId(userId)))
    .limit(1);
  return row ? (parseRequest(row)?.value.newEmail ?? null) : null;
}

/**
 * True when another user has the address, or holds a live reserve of it.
 * An expired reserve is removed here (the unique index would refuse a new
 * one). Call under the address lock.
 */
export async function emailTaken(
  tx: Tx,
  userId: string,
  email: string,
): Promise<boolean> {
  const [owner] = await tx
    .select({ id: schema.userTable.id })
    .from(schema.userTable)
    .where(sql`lower(${schema.userTable.email}) = ${email}`)
    .limit(1);
  if (owner && owner.id !== userId) return true;
  const [reserve] = await tx
    .select({ value: table.value, expiresAt: table.expiresAt })
    .from(table)
    .where(eq(table.identifier, reserveId(email)))
    .limit(1);
  if (!reserve) return false;
  if (reserve.expiresAt <= new Date()) {
    await tx.delete(table).where(eq(table.identifier, reserveId(email)));
    return false;
  }
  return reserve.value !== userId;
}
