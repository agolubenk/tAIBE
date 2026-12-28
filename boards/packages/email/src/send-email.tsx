import { render } from "@react-email/components";
import type { ReactElement } from "react";
import { config } from "dotenv-mono";
import * as nodemailer from "nodemailer";
import { instanceHost } from "./components/instance-host";
import { getSmtpTransportOptions, isSmtpConfigured } from "./smtp-config";
import { getSmtpErrorDetails } from "./smtp-error-details";
import EmailChangeConfirmEmail, {
  type EmailChangeConfirmEmailProps,
} from "./templates/email-change-confirm";
import EmailChangeNoticeEmail, {
  type EmailChangeNoticeEmailProps,
} from "./templates/email-change-notice";
import type { MagicLinkEmailProps } from "./templates/magic-link";
import MagicLinkEmail from "./templates/magic-link";
import NotificationEmail, {
  type NotificationEmailProps,
} from "./templates/notification";
import type { OtpEmailProps } from "./templates/otp";
import OtpEmail from "./templates/otp";
import PasswordChangedEmail, {
  type PasswordChangedEmailProps,
} from "./templates/password-changed";
import PasswordResetEmail, {
  type PasswordResetEmailProps,
} from "./templates/password-reset";
import PasskeyAddedEmail, {
  type PasskeyAddedEmailProps,
} from "./templates/passkey-added";
import ReauthCodeEmail, {
  type ReauthCodeEmailProps,
} from "./templates/reauth-code";
import TrialReminderEmail, {
  type TrialReminderEmailProps,
} from "./templates/trial-reminder";
import WorkspaceInvitationEmail, {
  type WorkspaceInvitationEmailProps,
} from "./templates/workspace-invitation";

config();

const transporter = nodemailer.createTransport(getSmtpTransportOptions());

export const sendMagicLinkEmail = async (
  to: string,
  subject: string,
  data: MagicLinkEmailProps,
) => {
  const emailTemplate = await render(
    MagicLinkEmail({ email: to, instance: instanceHost(), ...data }),
  );
  try {
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
  } catch (error) {
    console.error("Error sending magic link email", getSmtpErrorDetails(error));
  }
};

export const sendOtpEmail = async (
  to: string,
  subject: string,
  data: OtpEmailProps,
) => {
  const emailTemplate = await render(
    OtpEmail({ email: to, instance: instanceHost(), ...data }),
  );
  try {
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
  } catch (error) {
    console.error("Error sending OTP email", getSmtpErrorDetails(error));
  }
};

export const sendPasswordResetEmail = async (
  to: string,
  subject: string,
  data: PasswordResetEmailProps,
) => {
  let emailTemplate: string;
  try {
    emailTemplate = await render(
      PasswordResetEmail({ email: to, instance: instanceHost(), ...data }),
    );
  } catch {
    console.error("Error rendering password reset email");
    return;
  }
  try {
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
  } catch (error) {
    console.error(
      "Error sending password reset email",
      getSmtpErrorDetails(error),
    );
  }
};

export type EmailResult = {
  success: boolean;
  reason?: "SMTP_NOT_CONFIGURED";
};

export const sendWorkspaceInvitationEmail = async (
  to: string,
  subject: string,
  data: WorkspaceInvitationEmailProps,
): Promise<EmailResult> => {
  if (!isSmtpConfigured()) {
    return { success: false, reason: "SMTP_NOT_CONFIGURED" };
  }

  try {
    const emailTemplate = await render(
      WorkspaceInvitationEmail({ instance: instanceHost(), ...data, to }),
    );
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
    return { success: true };
  } catch (error) {
    console.error(
      "Error sending workspace invitation email",
      getSmtpErrorDetails(error),
    );
    throw error;
  }
};

export const sendNotificationEmail = async (
  to: string,
  subject: string,
  data: NotificationEmailProps,
): Promise<EmailResult> => {
  if (!isSmtpConfigured()) {
    return { success: false, reason: "SMTP_NOT_CONFIGURED" };
  }

  try {
    const emailTemplate = await render(NotificationEmail(data));
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
    return { success: true };
  } catch (error) {
    console.error(
      "Error sending notification email",
      getSmtpErrorDetails(error),
    );
    throw error;
  }
};

/** TB-31 R-5: the caller must know a failure — the user waits for this code. */
export const sendReauthCodeEmail = async (
  to: string,
  subject: string,
  data: ReauthCodeEmailProps,
): Promise<EmailResult> => {
  if (!isSmtpConfigured()) {
    return { success: false, reason: "SMTP_NOT_CONFIGURED" };
  }

  try {
    const emailTemplate = await render(
      ReauthCodeEmail({ email: to, instance: instanceHost(), ...data }),
    );
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
    return { success: true };
  } catch (error) {
    console.error(
      "Error sending reauth code email",
      getSmtpErrorDetails(error),
    );
    throw error;
  }
};

/**
 * TB-31 R-6: «A passkey was added». Without SMTP nothing is sent and the key
 * stays (like «Password changed», R-3); the caller logs a failure.
 */
export const sendPasskeyAddedEmail = async (
  to: string,
  subject: string,
  data: PasskeyAddedEmailProps,
): Promise<EmailResult> => {
  if (!isSmtpConfigured()) {
    return { success: false, reason: "SMTP_NOT_CONFIGURED" };
  }

  try {
    const emailTemplate = await render(
      PasskeyAddedEmail({ email: to, instance: instanceHost(), ...data }),
    );
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
    return { success: true };
  } catch (error) {
    console.error(
      "Error sending passkey added email",
      getSmtpErrorDetails(error),
    );
    throw error;
  }
};

/** TB-31 R-3: the password was changed from the profile. */
export const sendPasswordChangedEmail = async (
  to: string,
  subject: string,
  data: PasswordChangedEmailProps,
): Promise<EmailResult> =>
  sendSecurityEmail(
    to,
    subject,
    PasswordChangedEmail({ email: to, instance: instanceHost(), ...data }),
    "password changed",
  );

/** TB-31 R-4: a step of the email change; the caller logs a failure. */
export const sendEmailChangeConfirmEmail = async (
  to: string,
  subject: string,
  data: EmailChangeConfirmEmailProps,
): Promise<EmailResult> =>
  sendSecurityEmail(
    to,
    subject,
    EmailChangeConfirmEmail({ email: to, instance: instanceHost(), ...data }),
    "email change confirmation",
  );

/** TB-31 R-4: «Email changed» and «Change your password». */
export const sendEmailChangeNoticeEmail = async (
  to: string,
  subject: string,
  data: EmailChangeNoticeEmailProps,
): Promise<EmailResult> =>
  sendSecurityEmail(
    to,
    subject,
    EmailChangeNoticeEmail({ email: to, instance: instanceHost(), ...data }),
    "email change notice",
  );

async function sendSecurityEmail(
  to: string,
  subject: string,
  element: ReactElement,
  what: string,
): Promise<EmailResult> {
  if (!isSmtpConfigured()) {
    return { success: false, reason: "SMTP_NOT_CONFIGURED" };
  }
  try {
    const html = await render(element);
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html,
    });
    return { success: true };
  } catch (error) {
    console.error(`Error sending ${what} email`, getSmtpErrorDetails(error));
    throw error;
  }
}

export const sendTrialReminderEmail = async (
  to: string,
  subject: string,
  data: TrialReminderEmailProps,
) => {
  const emailTemplate = await render(
    TrialReminderEmail({ email: to, ...data }),
  );
  try {
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
  } catch (error) {
    console.error(
      "Error sending trial reminder email",
      getSmtpErrorDetails(error),
    );
  }
};
