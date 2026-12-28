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
import { passwordChangedReason } from "../components/security-reasons";
import { emailHtmlLang, resolveEmailLocale } from "./resolve-locale";

void React;

/**
 * TB-31 R-3: the password was changed from the profile. «This wasn't me»
 * opens the password reset page; if that page is used, the reset revokes the
 * sessions.
 */
export type PasswordChangedEmailProps = RequestContext & {
  resetLink: string;
  locale?: string | null;
};

const messages = {
  en: {
    preview: "The password of your tAI-Boards account was changed.",
    title: "Password changed",
    subtitle:
      "The password of your tAI-Boards account was changed, and your other sessions were signed out.",
    cta: "This wasn't me",
    fallback: "Button not working? Paste this link into your browser:",
    noteTitle: "Was it you?",
    note: "Then there is nothing to do. If it wasn't you, open the link: it leads to the password reset page. Set a new password there; every session is signed out.",
    footer: "tAI-Boards security email",
  },
  ru: {
    preview: "Пароль аккаунта tAI-Boards изменён.",
    title: "Пароль изменён",
    subtitle:
      "Пароль вашего аккаунта tAI-Boards изменён, остальные сеансы завершены.",
    cta: "Это не я",
    fallback: "Кнопка не работает? Вставьте эту ссылку в браузер:",
    noteTitle: "Это были вы?",
    note: "Тогда ничего делать не нужно. Если это были не вы, откройте ссылку: она ведёт на страницу сброса пароля. Задайте там новый пароль; все сеансы будут завершены.",
    footer: "Письмо безопасности tAI-Boards",
  },
} as const;

const subjects = {
  en: "The password of your tAI-Boards account was changed",
  ru: "Пароль аккаунта tAI-Boards изменён",
} as const;

export function passwordChangedSubject(locale?: string | null) {
  return subjects[resolveEmailLocale(locale)];
}

const PasswordChangedEmail = ({
  resetLink,
  locale,
  email,
  instance,
  requestedAt,
  device,
}: PasswordChangedEmailProps) => {
  const emailLocale = resolveEmailLocale(locale);
  const copy = messages[emailLocale];

  return (
    <EmailShell
      title={copy.title}
      preview={copy.preview}
      lang={emailHtmlLang(emailLocale)}
    >
      <EmailIntro title={copy.title} subtitle={copy.subtitle} />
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
      <EmailNote title={copy.noteTitle}>{copy.note}</EmailNote>
      <EmailFooter
        title={copy.footer}
        reason={
          email
            ? passwordChangedReason[emailLocale](email, instance)
            : undefined
        }
        links={footerLinks(emailLocale)}
      />
    </EmailShell>
  );
};

PasswordChangedEmail.PreviewProps = {
  resetLink: "https://cloud.kaneo.app/auth/forgot-password",
  locale: "en-US",
  email: "maya@example.com",
  instance: "cloud.kaneo.app",
  requestedAt: "2026-11-18T14:12:00.000Z",
  device: { browser: "Safari", os: "macOS" },
} as PasswordChangedEmailProps;

export default PasswordChangedEmail;
