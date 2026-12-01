import {
  emailChangeConfirmSubject,
  emailChangeNoticeSubject,
  sendEmailChangeConfirmEmail,
  sendEmailChangeNoticeEmail,
} from "@kaneo/email";
import {
  EMAIL_CHANGE_DENY_HINT,
  EMAIL_CHANGE_PAGE,
  EMAIL_CHANGE_TTL_HOURS,
  maskEmail,
} from "@kaneo/permissions";
import { getEmailRequestContext } from "../utils/email-request-context";
import type { ConfirmSend } from "./session-steps";

// TB-31 R-4: emails go after the commit, in the background. SMTP holds no
// lock and no pool connection, a rollback leaves no email about a request
// that does not exist, and a free and a taken address answer in equal time.
// A failure is only logged: the address is not logged.

const RESET_PAGE = "/auth/forgot-password";

function logFailure(what: string) {
  return (error: unknown) => {
    console.error(
      `[email-change] the «${what}» email was not sent:`,
      error instanceof Error ? error.message : error,
    );
  };
}

/** The confirm link of a step and its deny twin (`#t=<token>&a=deny`). */
export function emailChangeLinks(clientUrl: string, token: string) {
  const confirmLink = `${clientUrl.replace(/\/$/, "")}${EMAIL_CHANGE_PAGE}#t=${token}`;
  return { confirmLink, denyLink: `${confirmLink}&${EMAIL_CHANGE_DENY_HINT}` };
}

export function sendConfirmStep(
  send: ConfirmSend,
  clientUrl: string,
  headers: Headers | null | undefined,
): void {
  const target = send.step === "new" ? send.newEmail : maskEmail(send.newEmail);
  void sendEmailChangeConfirmEmail(
    send.to,
    emailChangeConfirmSubject(send.step, send.locale),
    {
      step: send.step,
      target,
      ...emailChangeLinks(clientUrl, send.token),
      hours: EMAIL_CHANGE_TTL_HOURS,
      locale: send.locale,
      ...getEmailRequestContext(headers),
    },
  ).catch(logFailure(`confirm ${send.step}`));
}

/**
 * «Email changed» to both addresses: the new one is masked in both. The
 * person did it (R-4, "changed") or an administrator did (R-9,
 * "admin-changed").
 */
export function sendChanged(input: {
  kind?: "changed" | "admin-changed";
  oldEmail: string;
  newEmail: string;
  locale: string | null;
  headers: Headers | null | undefined;
}): void {
  const kind = input.kind ?? "changed";
  const context = getEmailRequestContext(input.headers);
  for (const to of [input.oldEmail, input.newEmail]) {
    void sendEmailChangeNoticeEmail(
      to,
      emailChangeNoticeSubject(kind, input.locale),
      {
        kind,
        newEmail: maskEmail(input.newEmail),
        locale: input.locale,
        ...context,
      },
    ).catch(logFailure(kind));
  }
}

/** «Change your password» after «This wasn't me». */
export function sendNotMe(input: {
  email: string;
  locale: string | null;
  clientUrl: string;
  headers: Headers | null | undefined;
}): void {
  void sendEmailChangeNoticeEmail(
    input.email,
    emailChangeNoticeSubject("not-me", input.locale),
    {
      kind: "not-me",
      resetLink: `${input.clientUrl.replace(/\/$/, "")}${RESET_PAGE}`,
      locale: input.locale,
      ...getEmailRequestContext(input.headers),
    },
  ).catch(logFailure("not me"));
}
