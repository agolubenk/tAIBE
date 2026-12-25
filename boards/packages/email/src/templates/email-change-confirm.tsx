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
import {
  emailChangeAccountReason,
  emailChangeNewReason,
} from "../components/security-reasons";
import { emailHtmlLang, resolveEmailLocale } from "./resolve-locale";

void React;

/**
 * TB-31 R-4: a step of the email change waits for a click. "new" goes to the
 * new address (confirm it, or «This isn't my request»); "old" goes to the
 * account's address (confirm the change, or «This wasn't me»). The link opens
 * a page; only a button there changes anything.
 */
export type EmailChangeConfirmEmailProps = RequestContext & {
  step: "new" | "old";
  /** "new": the address in full; "old": masked (n***@example.com). */
  target: string;
  confirmLink: string;
  denyLink: string;
  /** Lifetime of the request in hours; the server passes its own TTL. */
  hours: number;
  locale?: string | null;
};

type Copy = {
  subject: string;
  title: string;
  subtitle: (target: string) => string;
  cta: string;
  denyTitle: string;
  deny: string;
  denyLabel: string;
};

const fallback = {
  en: "Button not working? Paste this link into your browser:",
  ru: "Кнопка не работает? Вставьте эту ссылку в браузер:",
} as const;

const lifetime = {
  en: (hours: number) => `The links work for ${hours} hours.`,
  ru: (hours: number) => `Ссылки действуют ${hours} ч.`,
} as const;

const messages: Record<"new" | "old", Record<keyof typeof fallback, Copy>> = {
  new: {
    en: {
      subject: "Confirm the new email for your tAI-Boards account",
      title: "Confirm the new email",
      subtitle: (target) =>
        `Someone asked to use ${target} as the email of a tAI-Boards account. Confirm it if it was you. The account keeps its current email until that address confirms too.`,
      cta: "Confirm",
      denyTitle: "Not your request?",
      deny: "Then open the link below: the request is removed and this address is not used.",
      denyLabel: "This isn't my request:",
    },
    ru: {
      subject: "Подтвердите новый адрес для аккаунта tAI-Boards",
      title: "Подтвердите новый адрес",
      subtitle: (target) =>
        `Кто-то указал ${target} как email аккаунта tAI-Boards. Если это были вы, подтвердите. Email аккаунта не изменится, пока смену не подтвердят и с текущего адреса.`,
      cta: "Подтвердить",
      denyTitle: "Вы этого не запрашивали?",
      deny: "Тогда откройте ссылку ниже: запрос удалится, и этот адрес не будет использован.",
      denyLabel: "Это не мой запрос:",
    },
  },
  old: {
    en: {
      subject: "Confirm the email change of your tAI-Boards account",
      title: "Confirm the email change",
      subtitle: (target) =>
        `The new address ${target} is confirmed. Confirm the change here, and the account signs in with the new address. Other sessions are signed out.`,
      cta: "Confirm the change",
      denyTitle: "Wasn't you?",
      deny: "Then open the link below: the change is stopped, passkeys and API keys added since the request are removed, and every session is signed out. Then change your password.",
      denyLabel: "This wasn't me:",
    },
    ru: {
      subject: "Подтвердите смену email аккаунта tAI-Boards",
      title: "Подтвердите смену email",
      subtitle: (target) =>
        `Новый адрес ${target} подтверждён. Подтвердите смену здесь, и вход в аккаунт пойдёт по новому адресу. Остальные сессии будут завершены.`,
      cta: "Подтвердить смену",
      denyTitle: "Это были не вы?",
      deny: "Тогда откройте ссылку ниже: смена остановится, ключи входа и API-ключи, добавленные после запроса, удалятся, и все сессии будут завершены. Затем смените пароль.",
      denyLabel: "Это был не я:",
    },
  },
};

export function emailChangeConfirmSubject(
  step: "new" | "old",
  locale?: string | null,
) {
  return messages[step][resolveEmailLocale(locale)].subject;
}

const EmailChangeConfirmEmail = ({
  step,
  target,
  confirmLink,
  denyLink,
  hours,
  locale,
  email,
  instance,
  requestedAt,
  device,
}: EmailChangeConfirmEmailProps) => {
  const emailLocale = resolveEmailLocale(locale);
  const copy = messages[step][emailLocale];
  const reason =
    step === "new" ? emailChangeNewReason : emailChangeAccountReason;

  return (
    <EmailShell
      title={copy.title}
      preview={copy.subtitle(target)}
      lang={emailHtmlLang(emailLocale)}
    >
      <EmailIntro title={copy.title} subtitle={copy.subtitle(target)} />
      <EmailButton href={confirmLink} icon="check-circle-light">
        {copy.cta}
      </EmailButton>
      <FallbackLink label={fallback[emailLocale]} href={confirmLink} />
      <RequestDetails
        locale={emailLocale}
        email={email}
        instance={instance}
        requestedAt={requestedAt}
        device={device}
      />
      <EmailNote title={copy.denyTitle}>
        {`${copy.deny} ${lifetime[emailLocale](hours)}`}
      </EmailNote>
      <FallbackLink label={copy.denyLabel} href={denyLink} />
      <EmailFooter
        title={copy.title}
        reason={email ? reason[emailLocale](email, instance) : undefined}
        links={footerLinks(emailLocale)}
      />
    </EmailShell>
  );
};

EmailChangeConfirmEmail.PreviewProps = {
  step: "new",
  target: "maya.new@example.com",
  confirmLink: "https://cloud.kaneo.app/account/email-change#t=example",
  denyLink: "https://cloud.kaneo.app/account/email-change#t=example&a=deny",
  hours: 24,
  locale: "en-US",
  email: "maya.new@example.com",
  instance: "cloud.kaneo.app",
  requestedAt: "2026-12-01T14:12:00.000Z",
  device: { browser: "Safari", os: "macOS" },
} as EmailChangeConfirmEmailProps;

export default EmailChangeConfirmEmail;
