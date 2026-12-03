import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { agentProfileTable } from "../../apps/api/src/database/forest-schema";
import { moveEmailChangeInitiator } from "../../apps/api/src/email-change/session-steps";
import { createApp } from "../../apps/api/src/index";
import {
  EMAIL_CHANGE_ERRORS,
  EMAIL_CHANGE_PAGE,
  EMAIL_CHANGE_ROUTES,
} from "../../packages/permissions/src";
import { signIn } from "./helpers/auth-session";
import { resetTestDatabase } from "./helpers/database";
import {
  type App,
  countSessions,
  expectError,
  expectNotFresh,
  get,
  person,
  post,
  sessionIdOf,
  staleSessions,
} from "./helpers/reauth";

// TB-31 R-4: a person changes the account email. Spec:
// docs/impl/impl-tb119-profile-login.md, R-4 and R-8.

const mail = vi.hoisted(() => ({
  smtp: true,
  confirm: vi.fn(async (..._args: unknown[]) => ({ success: true })),
  notice: vi.fn(async (..._args: unknown[]) => ({ success: true })),
}));
vi.mock("@kaneo/email", async (original) => ({
  ...(await original<object>()),
  isSmtpConfigured: () => mail.smtp,
  sendEmailChangeConfirmEmail: mail.confirm,
  sendEmailChangeNoticeEmail: mail.notice,
}));

beforeEach(async () => {
  await resetTestDatabase();
  mail.smtp = true;
  mail.confirm.mockReset();
  mail.confirm.mockResolvedValue({ success: true });
  mail.notice.mockReset();
  mail.notice.mockResolvedValue({ success: true });
});

const R = EMAIL_CHANGE_ROUTES;

/** The last confirmation email: to, step, the confirm and the deny token. */
function lastConfirm() {
  const [to, , data] = mail.confirm.mock.calls.at(-1) as [
    string,
    string,
    { step: string; target: string; confirmLink: string; denyLink: string },
  ];
  const [page, token = ""] = data.confirmLink.split("#t=");
  expect(page?.endsWith(EMAIL_CHANGE_PAGE)).toBe(true);
  expect(data.denyLink).toBe(`${data.confirmLink}&a=deny`);
  return { to, step: data.step, target: data.target, token };
}

async function emailOf(userId: string) {
  const [row] = await db
    .select({
      email: schema.userTable.email,
      verified: schema.userTable.emailVerified,
    })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, userId));
  return row;
}

const rowsLike = (prefix: string) =>
  db
    .select({ id: schema.verificationTable.id })
    .from(schema.verificationTable)
    .where(like(schema.verificationTable.identifier, `${prefix}%`));

async function start(app: App, cookies: string, newEmail: string) {
  return post(app, R.start, cookies, { newEmail });
}

async function startedPerson(app: App) {
  const ivan = await person(app);
  const newEmail = `${randomUUID()}@example.org`;
  expect((await start(app, ivan.cookies, newEmail)).status).toBe(202);
  return { ivan, newEmail, token: lastConfirm().token };
}

describe("TB-31 R-4: the email change, step by step", () => {
  it("new address, then the current one: the email changes, other sessions go, reset links die", async () => {
    const { app } = createApp();
    const ivan = await person(app);
    const before = await emailOf(ivan.userId);
    const other = await signIn(app, before?.email ?? "");
    const initiator = await sessionIdOf(app, ivan.cookies);
    await db.insert(schema.verificationTable).values({
      identifier: `reset-password:${randomUUID()}`,
      value: ivan.userId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const newEmail = `Ivan.${randomUUID()}@Example.org`;

    expect((await start(app, ivan.cookies, newEmail)).status).toBe(202);
    const first = lastConfirm();
    expect(first).toMatchObject({ to: newEmail.toLowerCase(), step: "new" });
    const status = await (await get(app, R.status, ivan.cookies)).json();
    expect(status).toMatchObject({
      available: true,
      request: { step: "new", newEmail: newEmail.toLowerCase() },
    });

    const shown = await post(app, R.inspect, "", { token: first.token });
    expect(await shown.json()).toMatchObject({
      step: "new",
      newEmail: newEmail.toLowerCase(),
      maskedOld: `${before?.email.slice(0, 1)}***@example.com`,
    });
    const step2 = await post(app, R.confirm, "", { token: first.token });
    expect(await step2.json()).toEqual({ result: "new-confirmed" });
    const second = lastConfirm();
    expect(second).toMatchObject({ to: before?.email, step: "old" });
    expect(second.target).toBe(`i***@example.org`);
    await expectError(
      await post(app, R.confirm, "", { token: first.token }),
      400,
      EMAIL_CHANGE_ERRORS.linkInvalid,
    );
    expect((await emailOf(ivan.userId))?.email).toBe(before?.email);

    const step3 = await post(app, R.confirm, "", { token: second.token });
    expect(await step3.json()).toEqual({ result: "changed" });
    expect(await emailOf(ivan.userId)).toEqual({
      email: newEmail.toLowerCase(),
      verified: true,
    });
    const sessions = await db
      .select({ id: schema.sessionTable.id })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, ivan.userId));
    expect(sessions.map((s) => s.id)).toEqual([initiator]);
    expect(await (await get(app, "/get-session", other)).json()).toBeNull();
    expect(await rowsLike("reset-password:")).toHaveLength(0);
    expect(await rowsLike("tb-email-change:")).toHaveLength(0);
    expect(await rowsLike("tb-email-reserve:")).toHaveLength(0);
    expect(mail.notice.mock.calls.map((call) => call[0]).sort()).toEqual(
      [before?.email, newEmail.toLowerCase()].sort(),
    );
    await expectError(
      await post(app, R.confirm, "", { token: second.token }),
      400,
      EMAIL_CHANGE_ERRORS.linkInvalid,
    );
  });

  it("a taken or reserved address: the same 202, no email, no request", async () => {
    const { app } = createApp();
    const owner = await person(app);
    const ownerEmail = (await emailOf(owner.userId))?.email ?? "";
    const { newEmail } = await startedPerson(app);
    const ivan = await person(app);
    mail.confirm.mockClear();

    expect(
      (await start(app, ivan.cookies, ownerEmail.toUpperCase())).status,
    ).toBe(202);
    expect((await start(app, ivan.cookies, newEmail)).status).toBe(202);
    expect(mail.confirm).not.toHaveBeenCalled();
    const status = await (await get(app, R.status, ivan.cookies)).json();
    expect(status).toMatchObject({ request: null });
  });

  it("refuses an agent address, the own address, a non-address and a stale session", async () => {
    const { app } = createApp();
    const ivan = await person(app);
    const own = (await emailOf(ivan.userId))?.email ?? "";
    await expectError(
      await start(app, ivan.cookies, "bot@agents.t-boards.invalid"),
      400,
      EMAIL_CHANGE_ERRORS.reservedEmail,
    );
    await expectError(
      await start(app, ivan.cookies, ` ${own.toUpperCase()} `),
      400,
      EMAIL_CHANGE_ERRORS.sameEmail,
    );
    await expectError(
      await start(app, ivan.cookies, "not an address"),
      400,
      EMAIL_CHANGE_ERRORS.invalidEmail,
    );
    await staleSessions(ivan.userId);
    await expectNotFresh(
      await start(app, ivan.cookies, `${randomUUID()}@example.org`),
      ["password", "emailCode"],
    );
    expect(mail.confirm).not.toHaveBeenCalled();
  });

  it("without SMTP the change is unavailable", async () => {
    const { app } = createApp();
    const ivan = await person(app);
    mail.smtp = false;
    expect(await (await get(app, R.status, ivan.cookies)).json()).toEqual({
      available: false,
      request: null,
    });
    await expectError(
      await start(app, ivan.cookies, `${randomUUID()}@example.org`),
      400,
      EMAIL_CHANGE_ERRORS.unavailable,
    );
  });
});

describe("TB-31 R-4/R-8: send again, cancel, the hour limit", () => {
  it("«Send again» gives a new token and kills the old one; 3 sends an hour, starts and resends together", async () => {
    const { app } = createApp();
    const { ivan, token } = await startedPerson(app);
    expect((await post(app, R.resend, ivan.cookies)).status).toBe(202);
    const fresh = lastConfirm().token;
    expect(fresh).not.toBe(token);
    await expectError(
      await post(app, R.inspect, "", { token }),
      400,
      EMAIL_CHANGE_ERRORS.linkInvalid,
    );
    expect((await post(app, R.inspect, "", { token: fresh })).status).toBe(200);
    expect(
      (await start(app, ivan.cookies, `${randomUUID()}@example.org`)).status,
    ).toBe(202);
    await expectError(
      await post(app, R.resend, ivan.cookies),
      429,
      EMAIL_CHANGE_ERRORS.tooMany,
    );
    await expectError(
      await start(app, ivan.cookies, `${randomUUID()}@example.org`),
      429,
      EMAIL_CHANGE_ERRORS.tooMany,
    );
    expect(mail.confirm).toHaveBeenCalledTimes(3);
  });

  it("a new start replaces the request: the first link stops working", async () => {
    const { app } = createApp();
    const { ivan, token } = await startedPerson(app);
    expect(
      (await start(app, ivan.cookies, `${randomUUID()}@example.org`)).status,
    ).toBe(202);
    await expectError(
      await post(app, R.confirm, "", { token }),
      400,
      EMAIL_CHANGE_ERRORS.linkInvalid,
    );
    expect(await rowsLike("tb-email-reserve:")).toHaveLength(1);
  });

  it("«Cancel» removes the request and its reserve; «Send again» then has nothing to send", async () => {
    const { app } = createApp();
    const { ivan, token } = await startedPerson(app);
    expect((await post(app, R.cancel, ivan.cookies)).status).toBe(200);
    expect(await rowsLike("tb-email-")).toHaveLength(1); // the rate counter
    await expectError(
      await post(app, R.inspect, "", { token }),
      400,
      EMAIL_CHANGE_ERRORS.linkInvalid,
    );
    await expectError(
      await post(app, R.resend, ivan.cookies),
      400,
      EMAIL_CHANGE_ERRORS.noRequest,
    );
  });
});

describe("TB-31 R-4: «This isn't my request» and «This wasn't me»", () => {
  it("the new address's deny link removes the request, nothing else", async () => {
    const { app } = createApp();
    const { ivan, token } = await startedPerson(app);
    // person() signs up (autoSignIn) and signs in: two sessions, both stay.
    const sessions = await countSessions(ivan.userId);
    expect(sessions).toBeGreaterThan(0);
    const done = await post(app, R.deny, "", { token });
    expect(await done.json()).toEqual({ result: "not-my-request" });
    expect(await rowsLike("tb-email-change:")).toHaveLength(0);
    expect(await rowsLike("tb-email-reserve:")).toHaveLength(0);
    expect(await countSessions(ivan.userId)).toBe(sessions);
    expect(mail.notice).not.toHaveBeenCalled();
  });

  it("the current address's deny link: keys made since the start and every session go, the password email", async () => {
    const { app } = createApp();
    const { ivan, token } = await startedPerson(app);
    const agentId = randomUUID();
    await db.insert(schema.userTable).values({
      id: agentId,
      name: "Agent",
      email: `${agentId}@agents.t-boards.invalid`,
    });
    await db.insert(agentProfileTable).values({
      userId: agentId,
      ownerId: ivan.userId,
      harness: "claude",
      session: "s-1",
    });
    const past = new Date(Date.now() - 60 * 60 * 1000);
    const later = new Date(Date.now() + 1000);
    const keys = await db
      .insert(schema.apikeyTable)
      .values([
        {
          referenceId: ivan.userId,
          key: randomUUID(),
          createdAt: past,
          updatedAt: past,
        },
        {
          referenceId: ivan.userId,
          key: randomUUID(),
          createdAt: later,
          updatedAt: later,
        },
        {
          referenceId: agentId,
          key: randomUUID(),
          createdAt: later,
          updatedAt: later,
        },
      ])
      .returning({ id: schema.apikeyTable.id });
    await db
      .insert(schema.passkeyTable)
      .values([
        passkey("pk-old", ivan.userId, past),
        passkey("pk-new", ivan.userId, later),
      ]);
    const step2 = await post(app, R.confirm, "", { token });
    expect(await step2.json()).toEqual({ result: "new-confirmed" });
    const oldToken = lastConfirm().token;

    const done = await post(app, R.deny, "", { token: oldToken });
    expect(await done.json()).toEqual({ result: "not-me" });
    const keysLeft = await db
      .select({ id: schema.apikeyTable.id })
      .from(schema.apikeyTable);
    expect(keysLeft.map((k) => k.id)).toEqual([keys[0]?.id]);
    const passkeys = await db
      .select({ id: schema.passkeyTable.id })
      .from(schema.passkeyTable);
    expect(passkeys.map((p) => p.id)).toEqual(["pk-old"]);
    expect(await countSessions(ivan.userId)).toBe(0);
    expect(await rowsLike("tb-email-change:")).toHaveLength(0);
    const [to, , data] = mail.notice.mock.calls[0] as [
      string,
      string,
      { kind: string; resetLink: string },
    ];
    expect(to).toBe((await emailOf(ivan.userId))?.email);
    expect(data.kind).toBe("not-me");
    expect(data.resetLink.endsWith("/auth/forgot-password")).toBe(true);
  });

  it("the last step finds the address taken meanwhile: 409, the request goes, the email stays", async () => {
    const { app } = createApp();
    const { ivan, newEmail, token } = await startedPerson(app);
    const before = (await emailOf(ivan.userId))?.email;
    await post(app, R.confirm, "", { token });
    const oldToken = lastConfirm().token;
    await db
      .delete(schema.verificationTable)
      .where(like(schema.verificationTable.identifier, "tb-email-reserve:%"));
    await db.insert(schema.userTable).values({
      id: randomUUID(),
      name: "Squatter",
      email: newEmail.toUpperCase(),
    });
    await expectError(
      await post(app, R.confirm, "", { token: oldToken }),
      409,
      EMAIL_CHANGE_ERRORS.emailTaken,
    );
    expect((await emailOf(ivan.userId))?.email).toBe(before);
    expect(await rowsLike("tb-email-change:")).toHaveLength(0);
  });
});

describe("TB-31 R-4/R-5: a passkey confirmation moves the initiator", () => {
  it("moves only from the session that started the change", async () => {
    const { app } = createApp();
    const { ivan } = await startedPerson(app);
    const from = await sessionIdOf(app, ivan.cookies);
    const initiator = async () => {
      const [row] = await db
        .select({ value: schema.verificationTable.value })
        .from(schema.verificationTable)
        .where(
          eq(
            schema.verificationTable.identifier,
            `tb-email-change:${ivan.userId}`,
          ),
        );
      return (JSON.parse(row?.value ?? "{}") as { initiatorSessionId?: string })
        .initiatorSessionId;
    };
    await moveEmailChangeInitiator(ivan.userId, "someone-else", "s-x");
    expect(await initiator()).toBe(from);
    await moveEmailChangeInitiator(ivan.userId, from, "s-new");
    expect(await initiator()).toBe("s-new");
  });
});

function passkey(id: string, userId: string, createdAt: Date) {
  return {
    id,
    publicKey: "x",
    userId,
    credentialID: `cred-${id}`,
    counter: 0,
    deviceType: "singleDevice",
    backedUp: false,
    createdAt,
  };
}
