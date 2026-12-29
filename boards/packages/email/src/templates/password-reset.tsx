import React from "react";
import { EmailButton } from "../components/email-button";
import { EmailFooter } from "../components/email-footer";
import { EmailIntro } from "../components/email-intro";
import { EmailNote } from "../components/email-note";
import { EmailShell } from "../components/email-shell";
import { FallbackLink } from "../components/fallback-link";
import { footerLinks } from "../components/footer-links";
import {
  type RequestContext,
  RequestDetails,
} from "../components/request-details";
import { passwordResetReason } from "../components/security-reasons";
import { emailHtmlLang, resolveEmailLocale } from "./resolve-locale";

void React;

export type PasswordResetEmailProps = RequestContext & {
  resetLink: string;
  userName?: string;
  locale?: string | null;
};

const messages = {
  en: {
    preview:
      "Use the link inside to choose a new password. It expires in 1 hour.",
    title: "Reset your password",
    subtitleWithName: (name: string) =>
      `Hi ${name}, use the button below to choose a new password. The link works once and expires in 1 hour.`,
    subtitleDefault:
      "Use the button below to choose a new password. The link works once and expires in 1 hour.",
    cta: "Reset password",
    fallback: "Button not working? Paste this link into your browser:",
    ignoreTitle: "Didn't ask for this?",
    ignore:
      "You can ignore this email. Your password stays the same until someone opens this link and sets a new one.",
    footer: "tAI-Boards security email",
  },
  ru: {
    preview: "Ссылка внутри — для нового пароля. Действует 1 час.",
    title: "Сброс пароля",
    subtitleWithName: (name: string) =>
      `Здравствуйте, ${name}! Нажмите кнопку ниже, чтобы задать новый пароль. Ссылка одноразовая и действует 1 час.`,
    subtitleDefault:
      "Нажмите кнопку ниже, чтобы задать новый пароль. Ссылка одноразовая и действует 1 час.",
    cta: "Сбросить пароль",
    fallback: "Кнопка не работает? Вставьте эту ссылку в браузер:",
    ignoreTitle: "Не запрашивали сброс?",
    ignore:
      "Просто проигнорируйте это письмо. Пароль не изменится, пока кто-то не откроет эту ссылку и не задаст новый.",
    footer: "Письмо безопасности tAI-Boards",
  },
} as const;

const PasswordResetEmail = ({
  resetLink,
  userName,
  locale,
  email,
  instance,
  requestedAt,
  device,
}: PasswordResetEmailProps) => {
  const emailLocale = resolveEmailLocale(locale);
  const copy = messages[emailLocale];

  return (
    <EmailShell
      title={copy.title}
      preview={copy.preview}
      lang={emailHtmlLang(emailLocale)}
    >
      <EmailIntro
        title={copy.title}
        subtitle={
          userName ? copy.subtitleWithName(userName) : copy.subtitleDefault
        }
      />
      <EmailButton href={resetLink} icon="key-round-light">
        {copy.cta}
      </EmailButton>
      <FallbackLink label={copy.fallback} href={resetLink} />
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
        reason={
          email ? passwordResetReason[emailLocale](email, instance) : undefined
        }
        links={footerLinks(emailLocale)}
      />
    </EmailShell>
  );
};

PasswordResetEmail.PreviewProps = {
  resetLink: "https://cloud.kaneo.app/auth/reset-password?token=example",
  userName: "Maya",
  locale: "en-US",
  email: "maya@example.com",
  instance: "cloud.kaneo.app",
  requestedAt: "2026-10-11T14:12:00.000Z",
  device: { browser: "Safari", os: "iPhone" },
} as PasswordResetEmailProps;

export default PasswordResetEmail;
