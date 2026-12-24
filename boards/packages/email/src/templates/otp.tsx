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
import { signInReason } from "../components/security-reasons";
import { OTP_EXPIRY_SECONDS } from "../otp-expiry";
import { emailHtmlLang, resolveEmailLocale } from "./resolve-locale";

void React;

export type OtpEmailProps = RequestContext & {
  otp: string;
  locale?: string | null;
};

const minutes = OTP_EXPIRY_SECONDS / 60;

const messages = {
  en: {
    preview: `Enter it on the sign-in page to continue. It expires in ${minutes} minutes.`,
    title: "Sign in to tAI-Boards",
    subtitle:
      "Enter this code on the sign-in page to finish signing in. It works once.",
    codeLabel: "Verification code",
    code: "is your tAI-Boards verification code.",
    expiry: `This code expires in ${minutes} minutes.`,
    ignoreTitle: "Didn't try to sign in?",
    ignore:
      "You can ignore this email. Nobody can get into your account without this code. tAI-Boards will never ask you to share it.",
    footer: "tAI-Boards security email",
  },
  ru: {
    preview: `Введите его на странице входа. Код действует ${minutes} мин.`,
    title: "Вход в tAI-Boards",
    subtitle:
      "Введите этот код на странице входа, чтобы завершить вход. Код одноразовый.",
    codeLabel: "Код для входа",
    code: "— код для входа в tAI-Boards.",
    expiry: `Код действует ${minutes} мин.`,
    ignoreTitle: "Не пытались войти?",
    ignore:
      "Просто проигнорируйте это письмо. Без этого кода никто не войдёт в аккаунт. tAI-Boards никогда не просит его сообщить.",
    footer: "Письмо безопасности tAI-Boards",
  },
} as const;

const OtpEmail = ({
  otp,
  locale,
  email,
  instance,
  requestedAt,
  device,
}: OtpEmailProps) => {
  const emailLocale = resolveEmailLocale(locale);
  const copy = messages[emailLocale];

  return (
    <EmailShell
      title={copy.title}
      preview={copy.preview}
      lang={emailHtmlLang(emailLocale)}
    >
      <EmailIntro title={copy.title} subtitle={copy.subtitle} />
      <OtpCode
        code={otp}
        label={copy.codeLabel}
        hint={`${otp} ${copy.code} ${copy.expiry}`}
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
        reason={email ? signInReason[emailLocale](email, instance) : undefined}
        links={footerLinks(emailLocale)}
      />
    </EmailShell>
  );
};

OtpEmail.PreviewProps = {
  otp: "482913",
  locale: "en-US",
  email: "maya@example.com",
  instance: "cloud.kaneo.app",
  requestedAt: "2026-10-11T14:12:00.000Z",
  device: { browser: "Safari", os: "iPhone" },
} as OtpEmailProps;

export default OtpEmail;
