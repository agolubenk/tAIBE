import { type EmailChangeInspect, maskEmail } from "@kaneo/permissions";
import { and, eq, gte, like, ne } from "drizzle-orm";
import db, { schema } from "../database";
import { isUniqueViolation } from "../database/unique-violation";
import { linkToken, newLinkSecret } from "../utils/link-token";
import { revokeKeysAndSessionsSince } from "../utils/revoke-keys-since";
import {
  deleteRequest,
  emailTaken,
  lockEmails,
  lockUser,
  type Request,
  requestByToken,
  type Tx,
  updateRequest,
} from "./rows";
import { accountOf, type ConfirmSend } from "./session-steps";

// TB-31 R-4, the link side: no session, the token is the proof. Nothing
// changes on opening the link; `confirm` and `deny` are separate POSTs.

/**
 * The token's request under the user lock. The first read finds the user;
 * the second, under the lock, sees what the last writer committed.
 */
async function lockedRequest(tx: Tx, token: string): Promise<Request | null> {
  const seen = await requestByToken(tx, token);
  if (!seen) return null;
  await lockUser(tx, seen.userId);
  const again = await requestByToken(tx, token);
  return again?.rowId === seen.rowId ? again : null;
}

/** What the page shows before a button is pressed; null — not valid. */
export async function inspectEmailChange(
  token: string,
): Promise<EmailChangeInspect | null> {
  const request = await requestByToken(db, token);
  if (!request) return null;
  const account = await accountOf(db, request.userId);
  if (!account) return null;
  return {
    step: request.value.step,
    maskedOld: maskEmail(account.email),
    newEmail: request.value.newEmail,
    expiresAt: request.expiresAt.toISOString(),
  };
}

export type ConfirmResult =
  | { kind: "invalid" }
  | { kind: "taken" }
  | { kind: "new-confirmed"; send: ConfirmSend }
  | {
      kind: "changed";
      userId: string;
      oldEmail: string;
      newEmail: string;
      locale: string | null;
      // Sessions signed out here; their sockets close after the commit.
      revokedSessionIds: string[];
    };

/** Step 2: the new address is confirmed; the current address gets a link. */
async function confirmNew(tx: Tx, request: Request): Promise<ConfirmResult> {
  const account = await accountOf(tx, request.userId);
  if (!account) return { kind: "invalid" };
  const { secret, hash } = newLinkSecret();
  const moved = await updateRequest(tx, request, {
    ...request.value,
    step: "old",
    oldTokenHash: hash,
  });
  if (!moved) return { kind: "invalid" };
  return {
    kind: "new-confirmed",
    send: {
      to: account.email,
      step: "old",
      token: linkToken(request.rowId, secret),
      newEmail: request.value.newEmail,
      locale: request.value.locale,
    },
  };
}

/** Sets the address; false — another account has it (sign-up takes no lock). */
async function setEmail(tx: Tx, userId: string, email: string) {
  try {
    await tx.transaction(async (savepoint) => {
      await savepoint
        .update(schema.userTable)
        .set({ email, emailVerified: true, updatedAt: new Date() })
        .where(eq(schema.userTable.id, userId));
    });
    return true;
  } catch (error) {
    if (isUniqueViolation(error)) return false;
    throw error;
  }
}

/**
 * Step 3: the current address confirms. The checks run again under the
 * locks; the index on lower(email) is the last line. Password reset links
 * sent to the old address stop working; every session but the one that
 * started the change is signed out.
 */
async function confirmOld(tx: Tx, request: Request): Promise<ConfirmResult> {
  const { userId } = request;
  const { newEmail } = request.value;
  await lockEmails(tx, [newEmail]);
  const account = await accountOf(tx, userId);
  if (!account) return { kind: "invalid" };
  if (
    (await emailTaken(tx, userId, newEmail)) ||
    !(await setEmail(tx, userId, newEmail))
  ) {
    await deleteRequest(tx, userId, newEmail);
    return { kind: "taken" };
  }
  const verification = schema.verificationTable;
  await tx
    .delete(verification)
    .where(
      and(
        like(verification.identifier, "reset-password:%"),
        eq(verification.value, userId),
      ),
    );
  await deleteRequest(tx, userId, newEmail);
  const revoked = await tx
    .delete(schema.sessionTable)
    .where(
      and(
        eq(schema.sessionTable.userId, userId),
        ne(schema.sessionTable.id, request.value.initiatorSessionId),
      ),
    )
    .returning({ id: schema.sessionTable.id });
  return {
    kind: "changed",
    userId,
    oldEmail: account.email,
    newEmail,
    locale: request.value.locale,
    revokedSessionIds: revoked.map((session) => session.id),
  };
}

export async function confirmEmailChange(
  token: string,
): Promise<ConfirmResult> {
  return db.transaction(async (tx) => {
    const request = await lockedRequest(tx, token);
    if (!request) return { kind: "invalid" };
    return request.value.step === "new"
      ? confirmNew(tx, request)
      : confirmOld(tx, request);
  });
}

export type DenyResult =
  | { kind: "invalid" }
  | { kind: "not-my-request" }
  | {
      kind: "not-me";
      userId: string;
      email: string;
      locale: string | null;
      // Agents that lost an API key: their sockets close too.
      agentIds: string[];
    };

/**
 * «This isn't my request» (the new address's link): the request goes.
 * «This wasn't me» (the current address's link): the request goes, and so
 * do the passkeys and API keys (the agents' too) made since the start, and
 * every session. Whoever started it may know the password.
 */
export async function denyEmailChange(token: string): Promise<DenyResult> {
  return db.transaction(async (tx) => {
    const request = await lockedRequest(tx, token);
    if (!request) return { kind: "invalid" };
    const { userId } = request;
    await lockEmails(tx, [request.value.newEmail]);
    await deleteRequest(tx, userId, request.value.newEmail);
    if (request.value.step === "new") return { kind: "not-my-request" };
    const since = new Date(request.value.startedAt);
    await tx
      .delete(schema.passkeyTable)
      .where(
        and(
          eq(schema.passkeyTable.userId, userId),
          gte(schema.passkeyTable.createdAt, since),
        ),
      );
    const agentIds = await revokeKeysAndSessionsSince(tx, userId, since);
    const account = await accountOf(tx, userId);
    if (!account) return { kind: "invalid" };
    return {
      kind: "not-me",
      userId,
      email: account.email,
      locale: request.value.locale,
      agentIds,
    };
  });
}
