import React from "react";
import { EmailFooter } from "../components/email-footer";
import { EmailIntro } from "../components/email-intro";
import { EmailNote } from "../components/email-note";
import { EmailShell } from "../components/email-shell";
import { footerLinks } from "../components/footer-links";
import { OtpCode } from "../components/otp-code";
import {
  type RequestContext,
  RequestDetails,
} from "../components/request-details";
import { reauthReason } from "../components/security-reasons";
import { emailHtmlLang, resolveEmailLocale } from "./resolve-locale";

void React;

/** TB-31 R-5: the code that confirms a sensitive action in a signed-in session. */
export type ReauthCodeEmailProps = RequestContext & {
  code: string;
  /** Lifetime of the code in minutes; the server passes its own TTL. */
  minutes: number;
  locale?: string | null;
};

const messages = {
  en: {
    preview: (m: number) =>
      `Enter it in tAI-Boards to confirm it's you. It expires in ${m} minutes.`,
    title: "Confirm it's you",
    subtitle:
      "Enter this code in tAI-Boards to continue with a protected action. It works once.",
    codeLabel: "Confirmation code",
    code: "is your tAI-Boards confirmation code.",
    expiry: (m: number) => `This code expires in ${m} minutes.`,
    ignoreTitle: "Didn't ask for this?",
    ignore:
      "Someone who is signed in to your account asked for it. If it wasn't you, sign out of your other sessions and change your password.",
    footer: "tAI-Boards security email",
  },
  ru: {
    preview: (m: number) =>
      `Введите его в tAI-Boards, чтобы подтвердить, что это вы. Код действует ${m} мин.`,
    title: "Подтвердите, что это вы",
    subtitle:
      "Введите этот код в tAI-Boards, чтобы продолжить защищённое действие. Код одноразовый.",
    codeLabel: "Код подтверждения",
    code: "— код подтверждения tAI-Boards.",
    expiry: (m: number) => `Код действует ${m} мин.`,
    ignoreTitle: "Не запрашивали код?",
    ignore:
      "Его запросил тот, кто вошёл в аккаунт. Если это были не вы, завершите остальные сессии и смените пароль.",
    footer: "Письмо безопасности tAI-Boards",
  },
} as const;

const subjects = {
  en: (code: string) => `${code} is your tAI-Boards confirmation code`,
  ru: (code: string) => `${code} — код подтверждения tAI-Boards`,
} as const;

export function reauthCodeSubject(code: string, locale?: string | null) {
  return subjects[resolveEmailLocale(locale)](code);
}

const ReauthCodeEmail = ({
  code,
  minutes,
  locale,
  email,
  instance,
  requestedAt,
  device,
}: ReauthCodeEmailProps) => {
  const emailLocale = resolveEmailLocale(locale);
  const copy = messages[emailLocale];

  return (
    <EmailShell
      title={copy.title}
      preview={copy.preview(minutes)}
      lang={emailHtmlLang(emailLocale)}
    >
      <EmailIntro title={copy.title} subtitle={copy.subtitle} />
      <OtpCode
        code={code}
        label={copy.codeLabel}
        hint={`${code} ${copy.code} ${copy.expiry(minutes)}`}
      />
      <RequestDetails
        locale={emailLocale}
        email={email}
        instance={instance}
        requestedAt={requestedAt}
        device={device}
      />
      <EmailNote title={copy.ignoreTitle}>{copy.ignore}</EmailNote>
      <EmailFooter
        title={copy.footer}
        reason={email ? reauthReason[emailLocale](email, instance) : undefined}
        links={footerLinks(emailLocale)}
      />
    </EmailShell>
  );
};

ReauthCodeEmail.PreviewProps = {
  code: "482913",
  minutes: 10,
  locale: "en-US",
  email: "maya@example.com",
  instance: "cloud.kaneo.app",
  requestedAt: "2026-10-11T14:12:00.000Z",
  device: { browser: "Safari", os: "iPhone" },
} as ReauthCodeEmailProps;

export default ReauthCodeEmail;
