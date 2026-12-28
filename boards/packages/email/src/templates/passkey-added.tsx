import React from "react";
import { EmailButton } from "../components/email-button";
import { EmailFooter } from "../components/email-footer";
import { EmailIntro } from "../components/email-intro";
import { EmailNote } from "../components/email-note";
import { EmailShell } from "../components/email-shell";
import { FallbackLink } from "../components/fallback-link";
import { formatDate } from "../components/format-date";
import { footerLinks } from "../components/footer-links";
import {
  type RequestContext,
  RequestDetails,
} from "../components/request-details";
import { passkeyAddedReason } from "../components/security-reasons";
import { emailHtmlLang, resolveEmailLocale } from "./resolve-locale";

void React;

/**
 * TB-31 R-6: a passkey was added to the account. «This wasn't me» opens the
 * page that removes the key, the API keys made after it, and every session.
 */
export type PasskeyAddedEmailProps = RequestContext & {
  /** null — the key has no name: the email says «Passkey from <date>». */
  keyName: string | null;
  alertLink: string;
  /** Lifetime of the link in days; the server passes its own TTL. */
  days: number;
  locale?: string | null;
};

const messages = {
  en: {
    preview: (name: string) =>
      `The passkey "${name}" can now sign in to your tAI-Boards account.`,
    title: "A passkey was added",
    subtitle: (name: string) =>
      `The passkey "${name}" was added to your account. It signs in without a password.`,
    cta: "This wasn't me",
    fallback: "Button not working? Paste this link into your browser:",
    noteTitle: "Was it you?",
    note: (days: number) =>
      `Then there is nothing to do. If it wasn't you, open the link: it removes this key, the API keys made after it, and signs out every session. The link works for ${days} days.`,
    footer: "tAI-Boards security email",
    unnamed: (date: string) => `Passkey from ${date}`,
  },
  ru: {
    preview: (name: string) =>
      `С ключом входа «${name}» теперь можно войти в аккаунт tAI-Boards.`,
    title: "Добавлен ключ входа",
    subtitle: (name: string) =>
      `К аккаунту добавлен ключ входа «${name}». С ним вход идёт без пароля.`,
    cta: "Это был не я",
    fallback: "Кнопка не работает? Вставьте эту ссылку в браузер:",
    noteTitle: "Это были вы?",
    note: (days: number) =>
      `Тогда ничего делать не нужно. Если это были не вы, откройте ссылку: она удалит этот ключ и API-ключи, созданные после него, и завершит все сессии. Ссылка действует ${days} дн.`,
    footer: "Письмо безопасности tAI-Boards",
    unnamed: (date: string) => `Ключ входа от ${date}`,
  },
} as const;

const subjects = {
  en: (name: string) =>
    `A passkey was added to your tAI-Boards account: ${name}`,
  ru: (name: string) => `К аккаунту tAI-Boards добавлен ключ входа: ${name}`,
} as const;

/** The name the email shows: the key's own, or «Passkey from <date>». */
export function passkeyDisplayName(
  keyName: string | null,
  addedAt: Date | string,
  locale?: string | null,
): string {
  if (keyName) return keyName;
  const emailLocale = resolveEmailLocale(locale);
  const date = formatDate(addedAt, emailHtmlLang(emailLocale)) ?? "";
  return messages[emailLocale].unnamed(date);
}

export function passkeyAddedSubject(name: string, locale?: string | null) {
  return subjects[resolveEmailLocale(locale)](name);
}

const PasskeyAddedEmail = ({
  keyName,
  alertLink,
  days,
  locale,
  email,
  instance,
  requestedAt,
  device,
}: PasskeyAddedEmailProps) => {
  const emailLocale = resolveEmailLocale(locale);
  const copy = messages[emailLocale];
  const name = passkeyDisplayName(keyName, requestedAt ?? new Date(), locale);

  return (
    <EmailShell
      title={copy.title}
      preview={copy.preview(name)}
      lang={emailHtmlLang(emailLocale)}
    >
      <EmailIntro title={copy.title} subtitle={copy.subtitle(name)} />
      <EmailButton href={alertLink} icon="key-round-light">
        {copy.cta}
      </EmailButton>
      <FallbackLink label={copy.fallback} href={alertLink} />
      <RequestDetails
        locale={emailLocale}
        email={email}
        instance={instance}
        requestedAt={requestedAt}
        device={device}
      />
      <EmailNote title={copy.noteTitle}>{copy.note(days)}</EmailNote>
      <EmailFooter
        title={copy.footer}
        reason={
          email ? passkeyAddedReason[emailLocale](email, instance) : undefined
        }
        links={footerLinks(emailLocale)}
      />
    </EmailShell>
  );
};

PasskeyAddedEmail.PreviewProps = {
  keyName: "MacBook",
  alertLink: "https://cloud.kaneo.app/account/passkey-alert#t=example",
  days: 7,
  locale: "en-US",
  email: "maya@example.com",
  instance: "cloud.kaneo.app",
  requestedAt: "2026-11-18T14:12:00.000Z",
  device: { browser: "Safari", os: "macOS" },
} as PasskeyAddedEmailProps;

export default PasskeyAddedEmail;
