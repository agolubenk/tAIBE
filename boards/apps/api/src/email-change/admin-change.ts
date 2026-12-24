import { EMAIL_CHANGE_ERRORS } from "@kaneo/permissions";
import { APIError } from "better-auth/api";
import { and, eq, ne, sql } from "drizzle-orm";
import db, { schema } from "../database";
import { isUniqueViolation } from "../database/unique-violation";
import { adminEmailChanges } from "../user/controllers/clear-email-verification-on-admin-change";
import { revokeUserConnections } from "../ws";
import { changeError } from "./errors";
import { sendChanged } from "./notify";
import {
  deleteRequest,
  deleteResetTokens,
  emailTaken,
  lockEmails,
  lockUser,
  requestEmail,
  type Tx,
} from "./rows";
import { accountOf } from "./session-steps";

// TB-31 R-9: the old mailbox is lost, so another administrator sets the
// email in the users panel (`/admin/update-user`). Spec:
// docs/impl/impl-tb119-profile-login.md, R-9. The fresh session of the
// administrator is checked by reauth/guard.ts.

type AdminUpdateContext = {
  path?: string;
  body?: { userId?: unknown } | null;
  context?: { session?: { user: { id: string } } | null };
};

// The code and text of better-auth's own check (admin/error-codes), so the
// panel shows one message for both.
const taken = () =>
  new APIError("BAD_REQUEST", {
    code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
    message: "User already exists. Use another email.",
  });

type Changed = { oldEmail: string; newEmail: string; locale: string | null };

/**
 * The change itself, in one transaction under the R-4 locks: the user, then
 * the addresses. The account's request to change the email and its reserve
 * go (else step 3 would confirm with an address that is no longer the
 * account's); password reset links and all sessions go. Null — no change.
 */
async function setEmailByAdmin(
  tx: Tx,
  userId: string,
  email: string,
): Promise<Changed | "reserved" | null> {
  await lockUser(tx, userId);
  const requested = await requestEmail(tx, userId);
  await lockEmails(tx, requested ? [requested, email] : [email]);
  const account = await accountOf(tx, userId);
  if (!account || account.email === email) return null;
  const [owner] = await tx
    .select({ id: schema.userTable.id })
    .from(schema.userTable)
    .where(
      and(
        sql`lower(${schema.userTable.email}) = ${email}`,
        ne(schema.userTable.id, userId),
      ),
    )
    .limit(1);
  if (owner) throw taken();
  if (await emailTaken(tx, userId, email)) return "reserved";
  try {
    await tx
      .update(schema.userTable)
      .set({ email, emailVerified: false, updatedAt: new Date() })
      .where(eq(schema.userTable.id, userId));
  } catch (error) {
    if (isUniqueViolation(error)) throw taken();
    throw error;
  }
  await deleteResetTokens(tx, userId);
  await deleteRequest(tx, userId, requested);
  await tx
    .delete(schema.sessionTable)
    .where(eq(schema.sessionTable.userId, userId));
  return { oldEmail: account.email, newEmail: email, locale: account.locale };
}

/**
 * `databaseHooks.user.update.before` for an administrator's update. Runs
 * after better-auth's permission checks; better-auth then writes the same
 * email and `emailVerified = false` again. Sockets and emails go after the
 * commit. Anything but an email change of another user passes unchanged.
 */
export async function adminEmailChangeHook(
  data: Record<string, unknown>,
  ctx: AdminUpdateContext | null | undefined,
): Promise<{ data: Record<string, unknown> } | undefined> {
  if (ctx?.path !== "/admin/update-user" || !Object.hasOwn(data, "email"))
    return undefined;
  const userId = String(ctx.body?.userId ?? "");
  // What better-auth writes (internal-adapter updateUser).
  const email = String(data.email).toLowerCase();
  if (!(await adminEmailChanges(userId, email))) return undefined;
  if (userId === ctx.context?.session?.user.id)
    throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.ownViaProfile);
  const changed = await db.transaction((tx) =>
    setEmailByAdmin(tx, userId, email),
  );
  if (changed === "reserved")
    throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.reserved);
  if (changed) {
    await revokeUserConnections(userId);
    // The administrator's device is not the account's: no request details.
    sendChanged({ ...changed, kind: "admin-changed", headers: null });
  }
  return { data: { ...data, email, emailVerified: false } };
}
