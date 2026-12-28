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
  sendMagicLinkEmail,
  sendNotificationEmail,
  sendOtpEmail,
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
});
