import type { EmailChangeStatus, EmailChangeStep } from "@kaneo/permissions";
import { eq } from "drizzle-orm";
import db, { schema } from "../database";
import { linkToken, newLinkSecret } from "../utils/link-token";
import { takeEmailChangeSend } from "./rate";
import {
  deleteRequest,
  emailTaken,
  insertRequest,
  liveRequest,
  lockEmails,
  lockUser,
  requestEmail,
  type Tx,
  updateRequest,
} from "./rows";

// TB-31 R-4, the profile side: a signed-in person starts, resends or
// cancels the change. Every write takes the user lock, then address locks.

/** An email to send after the commit: the confirmation of one step. */
export type ConfirmSend = {
  to: string;
  step: EmailChangeStep;
  token: string;
  newEmail: string;
  locale: string | null;
};

export type SendResult =
  | { kind: "sent"; send: ConfirmSend }
  | { kind: "silent" }
  | { kind: "too-many" }
  | { kind: "no-request" };

/** The account's email (lower case, as the change compares it) and locale. */
export async function accountOf(tx: Tx | typeof db, userId: string) {
  const [row] = await tx
    .select({ email: schema.userTable.email, locale: schema.userTable.locale })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, userId))
    .limit(1);
  return row
    ? { email: row.email.trim().toLowerCase(), locale: row.locale }
    : null;
}

/**
 * Step 1. The latest start wins: the previous request and its reserve go in
 * any case. A taken, reserved or the account's own address gets no request
 * and no email, and the caller answers the same 202 (R-4).
 */
export async function startEmailChange(input: {
  userId: string;
  sessionId: string;
  newEmail: string;
}): Promise<SendResult> {
  const { userId, sessionId, newEmail } = input;
  return db.transaction(async (tx) => {
    await lockUser(tx, userId);
    if (!(await takeEmailChangeSend(tx, userId))) return { kind: "too-many" };
    const previous = await requestEmail(tx, userId);
    await lockEmails(tx, previous ? [previous, newEmail] : [newEmail]);
    await deleteRequest(tx, userId, previous);
    const account = await accountOf(tx, userId);
    if (!account || account.email === newEmail) return { kind: "silent" };
    if (await emailTaken(tx, userId, newEmail)) return { kind: "silent" };
    const { secret, hash } = newLinkSecret();
    const rowId = await insertRequest(tx, userId, {
      newEmail,
      step: "new",
      newTokenHash: hash,
      oldTokenHash: null,
      initiatorSessionId: sessionId,
      locale: account.locale,
      startedAt: new Date().toISOString(),
    });
    return {
      kind: "sent",
      send: {
        to: newEmail,
        step: "new",
        token: linkToken(rowId, secret),
        newEmail,
        locale: account.locale,
      },
    };
  });
}

/**
 * «Send again»: the email of the current step with a new token; the old
 * token of that step stops working. The hour limit is shared with step 1.
 */
export async function resendEmailChange(userId: string): Promise<SendResult> {
  return db.transaction(async (tx) => {
    await lockUser(tx, userId);
    const request = await liveRequest(tx, userId);
    if (!request) return { kind: "no-request" };
    if (!(await takeEmailChangeSend(tx, userId))) return { kind: "too-many" };
    const account = await accountOf(tx, userId);
    if (!account) return { kind: "no-request" };
    const { secret, hash } = newLinkSecret();
    const { value } = request;
    const next =
      value.step === "new"
        ? { ...value, newTokenHash: hash }
        : { ...value, oldTokenHash: hash };
    if (!(await updateRequest(tx, request, next)))
      return { kind: "no-request" };
    return {
      kind: "sent",
      send: {
        to: value.step === "new" ? value.newEmail : account.email,
        step: value.step,
        token: linkToken(request.rowId, secret),
        newEmail: value.newEmail,
        locale: value.locale,
      },
    };
  });
}

/** «Cancel» in the profile: the request and its reserve go. */
export async function cancelEmailChange(userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockUser(tx, userId);
    const email = await requestEmail(tx, userId);
    if (email !== null) await lockEmails(tx, [email]);
    await deleteRequest(tx, userId, email);
  });
}

/** What the profile shows: the new address in full (R-4). */
export async function emailChangeRequest(
  userId: string,
): Promise<EmailChangeStatus["request"]> {
  const request = await liveRequest(db, userId);
  if (!request) return null;
  return {
    step: request.value.step,
    newEmail: request.value.newEmail,
    expiresAt: request.expiresAt.toISOString(),
  };
}

/**
 * R-5: a passkey confirmation replaces the session that started the change.
 * The new session takes its place, so step 3 does not sign it out.
 */
export async function moveEmailChangeInitiator(
  userId: string,
  fromSessionId: string,
  toSessionId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockUser(tx, userId);
    const request = await liveRequest(tx, userId);
    if (!request || request.value.initiatorSessionId !== fromSessionId) return;
    await updateRequest(tx, request, {
      ...request.value,
      initiatorSessionId: toSessionId,
    });
  });
}
