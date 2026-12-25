import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import {
  EMAIL_CHANGE_ERRORS,
  EMAIL_CHANGE_ROUTES,
} from "../../packages/permissions/src";
import { signUpWithSession } from "./helpers/auth-session";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";
import { countSessions, expectError, person, post } from "./helpers/reauth";

const mail = vi.hoisted(() => ({
  confirm: vi.fn(async (..._args: unknown[]) => ({ success: true })),
  notice: vi.fn(async (..._args: unknown[]) => ({ success: true })),
}));
vi.mock("@kaneo/email", async (original) => ({
  ...(await original<object>()),
  isSmtpConfigured: () => true,
  sendEmailChangeConfirmEmail: mail.confirm,
  sendEmailChangeNoticeEmail: mail.notice,
}));

type App = ReturnType<typeof createApp>["app"];

async function updateUser(
  app: App,
  cookies: string,
  userId: string,
  data: Record<string, unknown>,
) {
  return app.request("/api/auth/admin/update-user", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: cookies },
    body: JSON.stringify({ userId, data }),
  });
}

async function loadUser(userId: string) {
  const [user] = await db
    .select({
      email: schema.userTable.email,
      emailVerified: schema.userTable.emailVerified,
      name: schema.userTable.name,
    })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, userId));
  return user;
}

describe("API integration: admin email change", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    mail.confirm.mockClear();
    mail.notice.mockClear();
  });

  it("clears emailVerified when an administrator changes a user's email", async () => {
    const { app } = createApp();
    const admin = await signUpWithSession(app, {
      email: "admin@example.com",
      name: "Instance Admin",
      role: "admin",
    });
    const target = await createWorkspaceMember({ role: "member" });
    expect((await loadUser(target.user.id))?.emailVerified).toBe(true);

    const response = await updateUser(app, admin.cookies, target.user.id, {
      email: "renamed@example.com",
    });

    expect(response.status).toBe(200);
    expect(await loadUser(target.user.id)).toMatchObject({
      email: "renamed@example.com",
      emailVerified: false,
    });
  });

  it("keeps emailVerified when the submitted email only differs in case or whitespace", async () => {
    const { app } = createApp();
    const admin = await signUpWithSession(app, {
      email: "admin@example.com",
      name: "Instance Admin",
      role: "admin",
    });
    const target = await createWorkspaceMember({ role: "member" });

    const response = await updateUser(app, admin.cookies, target.user.id, {
      email: target.user.email.toUpperCase(),
      name: "Renamed Member",
    });

    expect(response.status).toBe(200);
    expect(await loadUser(target.user.id)).toMatchObject({
      email: target.user.email,
      emailVerified: true,
      name: "Renamed Member",
    });
  });

  it("keeps emailVerified when the update does not touch the email", async () => {
    const { app } = createApp();
    const admin = await signUpWithSession(app, {
      email: "admin@example.com",
      name: "Instance Admin",
      role: "admin",
    });
    const target = await createWorkspaceMember({ role: "member" });

    const response = await updateUser(app, admin.cookies, target.user.id, {
      name: "Renamed Member",
    });

    expect(response.status).toBe(200);
    expect(await loadUser(target.user.id)).toMatchObject({
      emailVerified: true,
      name: "Renamed Member",
    });
  });
});

const rowsLike = (prefix: string) =>
  db
    .select({ id: schema.verificationTable.id })
    .from(schema.verificationTable)
    .where(like(schema.verificationTable.identifier, `${prefix}%`));

async function instanceAdmin(app: App) {
  return signUpWithSession(app, {
    email: `admin-${randomUUID()}@example.com`,
    name: "Instance Admin",
    role: "admin",
  });
}

describe("TB-31 R-9: an administrator sets another user's email", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    mail.confirm.mockClear();
    mail.notice.mockClear();
  });

  it("refuses an address reserved by another user's live request (TB-293)", async () => {
    const { app } = createApp();
    const admin = await instanceAdmin(app);
    const ivan = await person(app);
    const target = await createWorkspaceMember({ role: "member" });
    const wanted = `${randomUUID()}@example.org`;
    expect(
      (
        await post(app, EMAIL_CHANGE_ROUTES.start, ivan.cookies, {
          newEmail: wanted,
        })
      ).status,
    ).toBe(202);

    const response = await updateUser(app, admin.cookies, target.user.id, {
      email: wanted,
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { code?: string };
    expect(body.code).toBe(EMAIL_CHANGE_ERRORS.reserved);
    expect((await loadUser(target.user.id))?.email).toBe(target.user.email);
    expect(await rowsLike("tb-email-change:")).toHaveLength(1);
  });

  it("signs the user out, kills reset links and the user's own change, emails both addresses", async () => {
    const { app } = createApp();
    const admin = await instanceAdmin(app);
    // signUpWithSession signs up (autoSignIn) and signs in: count, not «one».
    const adminSessions = await countSessions(admin.userId);
    const ivan = await person(app);
    const oldEmail = (await loadUser(ivan.userId))?.email ?? "";
    const wanted = `${randomUUID()}@example.org`;
    expect(
      (
        await post(app, EMAIL_CHANGE_ROUTES.start, ivan.cookies, {
          newEmail: wanted,
        })
      ).status,
    ).toBe(202);
    const [, , data] = mail.confirm.mock.calls.at(-1) as [
      string,
      string,
      { confirmLink: string },
    ];
    const token = data.confirmLink.split("#t=")[1] ?? "";
    await db.insert(schema.verificationTable).values({
      identifier: `reset-password:${randomUUID()}`,
      value: ivan.userId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const response = await updateUser(app, admin.cookies, ivan.userId, {
      email: "Recovered@Example.com",
    });

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await loadUser(ivan.userId)).toMatchObject({
      email: "recovered@example.com",
      emailVerified: false,
    });
    expect(await countSessions(ivan.userId)).toBe(0);
    expect(await rowsLike("reset-password:")).toHaveLength(0);
    expect(await rowsLike("tb-email-change:")).toHaveLength(0);
    expect(await rowsLike("tb-email-reserve:")).toHaveLength(0);
    await expectError(
      await post(app, EMAIL_CHANGE_ROUTES.confirm, "", { token }),
      400,
      EMAIL_CHANGE_ERRORS.linkInvalid,
    );
    const sent = mail.notice.mock.calls.map(
      (call) =>
        [call[0], call[2] as { kind: string; newEmail: string }] as const,
    );
    expect(sent.map(([to]) => to).sort()).toEqual(
      [oldEmail, "recovered@example.com"].sort(),
    );
    for (const [, props] of sent) {
      expect(props).toMatchObject({
        kind: "admin-changed",
        newEmail: "r***@example.com",
      });
    }
    expect(await countSessions(admin.userId)).toBe(adminSessions);
  });

  it("refuses the administrator's own email: that goes through the profile", async () => {
    const { app } = createApp();
    const admin = await instanceAdmin(app);
    const adminSessions = await countSessions(admin.userId);
    await expectError(
      await updateUser(app, admin.cookies, admin.userId, {
        email: `${randomUUID()}@example.org`,
      }),
      400,
      EMAIL_CHANGE_ERRORS.ownViaProfile,
    );
    expect(mail.notice).not.toHaveBeenCalled();
    expect(await countSessions(admin.userId)).toBe(adminSessions);
  });

  it("refuses an address another account has, in any case; nothing changes", async () => {
    const { app } = createApp();
    const admin = await instanceAdmin(app);
    const ivan = await person(app);
    const ivanSessions = await countSessions(ivan.userId);
    const maria = await person(app);
    const mariaEmail = (await loadUser(maria.userId))?.email ?? "";
    const before = await loadUser(ivan.userId);
    await expectError(
      await updateUser(app, admin.cookies, ivan.userId, {
        email: mariaEmail.toUpperCase(),
      }),
      400,
      "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
    );
    expect(await loadUser(ivan.userId)).toEqual(before);
    expect(await countSessions(ivan.userId)).toBe(ivanSessions);
    expect(mail.notice).not.toHaveBeenCalled();
  });
});
