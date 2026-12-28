import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { resetTestDatabase } from "./helpers/database";
import { PASSWORD, person, post } from "./helpers/reauth";

// TB-31 R-3: the «Password changed» email and its «This wasn't me» link to
// the password reset page. Spec: docs/impl/impl-tb119-profile-login.md, R-3.
const mail = vi.hoisted(() => ({
  send: vi.fn(async (..._args: unknown[]) => ({ success: true })),
}));
vi.mock("@kaneo/email", async (original) => ({
  ...(await original<object>()),
  sendPasswordChangedEmail: mail.send,
}));

const NEW_PASSWORD = "a new correct horse battery";

beforeEach(async () => {
  await resetTestDatabase();
  mail.send.mockReset();
  mail.send.mockResolvedValue({ success: true });
});

function changePassword(
  app: Awaited<ReturnType<typeof createApp>>["app"],
  cookies: string,
  currentPassword = PASSWORD,
) {
  return post(app, "/change-password", cookies, {
    currentPassword,
    newPassword: NEW_PASSWORD,
    revokeOtherSessions: true,
  });
}

describe("TB-31 R-3: «Password changed»", () => {
  it("emails the account after a successful change, with a reset-page link", async () => {
    const { app } = createApp();
    const email = `${randomUUID()}@example.com`;
    const ivan = await person(app);
    expect(ivan.userId).toBeTruthy();
    await db
      .update(schema.userTable)
      .set({ email, locale: "ru-RU" })
      .where(eq(schema.userTable.id, ivan.userId));

    const changed = await changePassword(app, ivan.cookies);
    expect(changed.status, await changed.clone().text()).toBe(200);

    expect(mail.send).toHaveBeenCalledTimes(1);
    const [to, subject, data] = mail.send.mock.calls[0] as [
      string,
      string,
      { resetLink: string; locale: string },
    ];
    expect(to).toBe(email);
    expect(subject).toBe("Пароль аккаунта tAI-Boards изменён");
    expect(data.locale).toBe("ru-RU");
    expect(data.resetLink.endsWith("/auth/forgot-password")).toBe(true);
  });

  it("sends nothing when the current password is wrong", async () => {
    const { app } = createApp();
    const ivan = await person(app);
    const changed = await changePassword(app, ivan.cookies, "not the password");
    expect(changed.status).toBe(400);
    expect(mail.send).not.toHaveBeenCalled();
  });

  it("changes the password even when the email fails", async () => {
    const { app } = createApp();
    mail.send.mockRejectedValue(new Error("smtp down"));
    const email = `${randomUUID()}@example.com`;
    const ivan = await person(app);
    await db
      .update(schema.userTable)
      .set({ email })
      .where(eq(schema.userTable.id, ivan.userId));
    const changed = await changePassword(app, ivan.cookies);
    expect(changed.status, await changed.clone().text()).toBe(200);
    const signIn = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: NEW_PASSWORD }),
    });
    expect(signIn.status).toBe(200);
  });
});
