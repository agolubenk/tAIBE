import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));

vi.mock("nodemailer", () => ({
  createTransport: () => ({ sendMail }),
}));
vi.mock("dotenv-mono", () => ({ config: () => ({}) }));

import {
  sendEmailChangeConfirmEmail,
  sendEmailChangeNoticeEmail,
  sendMagicLinkEmail,
  sendNotificationEmail,
  sendOtpEmail,
  sendPasskeyAddedEmail,
  sendPasswordChangedEmail,
  sendPasswordResetEmail,
  sendReauthCodeEmail,
  sendTrialReminderEmail,
  sendWorkspaceInvitationEmail,
} from "./send-email";

const SECRET = "recipient@example.com password=secret";
const SMTP_ERROR = {
  code: "EAUTH",
  responseCode: 535,
  response: SECRET,
  command: "AUTH PLAIN secret",
  message: "password",
  stack: "token",
};

const TO = "to@example.com";
const RESET_LINK = "https://example.com/account/reset#t=reset-token";
const ALERT_LINK = "https://example.com/account/passkey-alert#t=alert-token";
const CONFIRM_LINK = "https://example.com/account/email-change#t=confirm-token";
const DENY_LINK = `${CONFIRM_LINK}&a=deny`;

const CASES: Array<[string, () => Promise<unknown>]> = [
  [
    "magic link",
    () =>
      sendMagicLinkEmail(TO, "Sign in", {
        magicLink: "https://example.com/sign-in",
      }),
  ],
  ["OTP", () => sendOtpEmail(TO, "Code", { otp: "123456" })],
  [
    "trial reminder",
    () =>
      sendTrialReminderEmail(TO, "Trial", {
        workspaceName: "Acme",
        daysLeft: 3,
        billingUrl: "https://example.com/billing",
      }),
  ],
  [
    "notification",
    () =>
      sendNotificationEmail(TO, "Notification", {
        title: "Assigned",
        message: "A task was assigned",
      }),
  ],
  [
    "workspace invitation",
    () =>
      sendWorkspaceInvitationEmail(TO, "Invitation", {
        workspaceName: "Acme",
        inviterName: "Maya",
        inviterEmail: "maya@example.com",
        invitationLink: "https://example.com/invite",
        to: TO,
      }),
  ],
];

// TB-31 R-3/R-4/R-5/R-6: the security emails that report a changed password,
// an email change, a confirmation code or an added passkey. The caller waits
// for these, so each says success and throws on a relay failure.
const SECURITY_CASES: Array<[string, () => Promise<unknown>, string]> = [
  [
    "password changed",
    () =>
      sendPasswordChangedEmail(TO, "Password changed", {
        resetLink: RESET_LINK,
      }),
    RESET_LINK,
  ],
  [
    "email change confirmation",
    () =>
      sendEmailChangeConfirmEmail(TO, "Confirm email change", {
        step: "new",
        target: "new@example.com",
        confirmLink: CONFIRM_LINK,
        denyLink: DENY_LINK,
        hours: 24,
      }),
    CONFIRM_LINK,
  ],
  [
    "email change notice",
    () =>
      sendEmailChangeNoticeEmail(TO, "Email changed", {
        kind: "changed",
        newEmail: "n***@example.com",
      }),
    "n***@example.com",
  ],
  [
    "passkey added",
    () =>
      sendPasskeyAddedEmail(TO, "A passkey was added", {
        keyName: "Work key",
        alertLink: ALERT_LINK,
        days: 7,
      }),
    ALERT_LINK,
  ],
  [
    "reauth code",
    () =>
      sendReauthCodeEmail(TO, "Confirm it's you", {
        code: "123456",
        minutes: 10,
      }),
    "123456",
  ],
];

let env: Record<string, string | undefined> = {};

beforeAll(() => {
  env = { SMTP_HOST: process.env.SMTP_HOST, SMTP_FROM: process.env.SMTP_FROM };
  process.env.SMTP_HOST = "smtp.example.com";
  process.env.SMTP_FROM = "noreply@example.com";
});

afterAll(() => {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  sendMail.mockReset();
});

describe("sending with SMTP configured", () => {
  it.each(SECURITY_CASES)(
    "%s sends the rendered html with the envelope and reports success",
    async (_name, send, marker) => {
      sendMail.mockResolvedValueOnce({});

      const result = await send();

      expect(result).toEqual({ success: true });
      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          from: "noreply@example.com",
          to: TO,
          subject: expect.any(String),
          html: expect.stringContaining(marker),
        }),
      );
    },
  );

  it("password reset sends the reset link", async () => {
    sendMail.mockResolvedValueOnce({});

    await sendPasswordResetEmail(TO, "Reset your password", {
      resetLink: RESET_LINK,
    });

    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "noreply@example.com",
        to: TO,
        subject: "Reset your password",
        html: expect.stringContaining(RESET_LINK),
      }),
    );
  });
});

describe("SMTP is not configured", () => {
  it("security emails report SMTP_NOT_CONFIGURED and send nothing", async () => {
    const host = process.env.SMTP_HOST;
    delete process.env.SMTP_HOST;
    try {
      for (const [, send] of SECURITY_CASES) {
        await expect(send()).resolves.toEqual({
          success: false,
          reason: "SMTP_NOT_CONFIGURED",
        });
      }
      await expect(
        sendNotificationEmail(TO, "Notification", {
          title: "Assigned",
          message: "A task was assigned",
        }),
      ).resolves.toEqual({
        success: false,
        reason: "SMTP_NOT_CONFIGURED",
      });
      expect(sendMail).not.toHaveBeenCalled();
    } finally {
      process.env.SMTP_HOST = host;
    }
  });
});

describe("SMTP send failures", () => {
  it.each(CASES)("%s logs only the safe SMTP code", async (_name, send) => {
    sendMail.mockRejectedValueOnce(SMTP_ERROR);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await send().catch(() => undefined);

    expect(error).toHaveBeenCalledWith(expect.any(String), {
      code: "EAUTH",
      responseCode: 535,
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain(SECRET);
  });

  it.each(SECURITY_CASES)(
    "%s rejects and logs only the safe SMTP code",
    async (_name, send) => {
      sendMail.mockRejectedValueOnce(SMTP_ERROR);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(send()).rejects.toBe(SMTP_ERROR);

      expect(error).toHaveBeenCalledWith(expect.any(String), {
        code: "EAUTH",
        responseCode: 535,
      });
      expect(JSON.stringify(error.mock.calls)).not.toContain(SECRET);
    },
  );

  it("password reset logs the safe code and does not throw", async () => {
    sendMail.mockRejectedValueOnce(SMTP_ERROR);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      sendPasswordResetEmail(TO, "Reset your password", {
        resetLink: RESET_LINK,
      }),
    ).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(expect.any(String), {
      code: "EAUTH",
      responseCode: 535,
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain(SECRET);
  });
});
