import { eq } from "drizzle-orm";
import db, { schema } from "../../database";

/**
 * True when an admin update sets an email that differs from the target's
 * current one (trim, lower case). Shared by the TB-31 R-9 change
 * (email-change/admin-change.ts) and the R-5 fresh-session guard, so both
 * agree on what "an email change" is.
 */
export async function adminEmailChanges(
  userId: unknown,
  email: unknown,
): Promise<boolean> {
  if (userId === undefined || userId === null) {
    return false;
  }
  // The same coercion as better-auth's admin body (`z.coerce.string()`), so
  // ["id"] finds the user the update will change (TB-31 R-5, B2).
  const [current] = await db
    .select({ email: schema.userTable.email })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, String(userId)))
    .limit(1);
  if (!current) {
    return false;
  }
  const nextEmail = String(email ?? "")
    .trim()
    .toLowerCase();
  return nextEmail !== current.email.trim().toLowerCase();
}
