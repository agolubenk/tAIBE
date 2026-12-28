import { passwordChangedSubject, sendPasswordChangedEmail } from "@kaneo/email";
import { eq } from "drizzle-orm";
import db, { schema } from "../database";
import { getEmailRequestContext } from "../utils/email-request-context";

// TB-31 R-3: «This wasn't me» goes to the page that asks for a reset link.
const RESET_PAGE = "/auth/forgot-password";

/**
 * TB-31 R-3: «Password changed» to the account's address, in the background.
 * The password is already changed: no SMTP or a send error is only logged.
 */
export async function notifyPasswordChanged(
  userId: string,
  clientUrl: string,
  headers: Headers | null | undefined,
): Promise<void> {
  try {
    const [user] = await db
      .select({
        email: schema.userTable.email,
        locale: schema.userTable.locale,
      })
      .from(schema.userTable)
      .where(eq(schema.userTable.id, userId))
      .limit(1);
    if (!user) return;
    void sendPasswordChangedEmail(
      user.email,
      passwordChangedSubject(user.locale),
      {
        resetLink: `${clientUrl.replace(/\/$/, "")}${RESET_PAGE}`,
        locale: user.locale,
        ...getEmailRequestContext(headers),
      },
    ).catch(() => {
      console.error("[password] the «password changed» email was not sent");
    });
  } catch (error) {
    console.error(
      "[password] the «password changed» email was not scheduled:",
      error instanceof Error ? error.message : error,
    );
  }
}
