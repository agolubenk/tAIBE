import React from "react";
import { EmailButton } from "../components/email-button";
import { EmailFooter } from "../components/email-footer";
import { EmailIntro } from "../components/email-intro";
import { EmailNote } from "../components/email-note";
import { EmailShell } from "../components/email-shell";
import { footerLinks } from "../components/footer-links";
import {
  type RequestContext,
  RequestDetails,
} from "../components/request-details";
import { emailChangeAccountReason } from "../components/security-reasons";
import { emailHtmlLang, resolveEmailLocale } from "./resolve-locale";

void React;

/**
 * TB-31 R-4: what happened to the email change. "changed" goes to both
 * addresses after the last step. "admin-changed" goes to both addresses after
 * an administrator set the email (R-9). "not-me" goes to the account's address
 * after «This wasn't me»: whoever started the change may know the password.
 */
export type EmailChangeNoticeKind = "changed" | "admin-changed" | "not-me";

export type EmailChangeNoticeEmailProps = RequestContext & {
  kind: EmailChangeNoticeKind;
  /** "changed", "admin-changed": the new address, masked. */
  newEmail?: string;
  /** "not-me": the page that asks for a password reset link. */
  resetLink?: string;
  locale?: string | null;
};

type Copy = {
  subject: string;
  title: string;
  subtitle: (newEmail: string) => string;
  noteTitle: string;
  note: string;
  cta?: string;
};

type Locale = "en" | "ru";

const messages: Record<EmailChangeNoticeKind, Record<Locale, Copy>> = {
  changed: {
    en: {
      subject: "The email of your tAI-Boards account was changed",
      title: "The email was changed",
      subtitle: (newEmail) =>
        `The account's email is now ${newEmail}. Sign in with the new address.`,
      noteTitle: "Wasn't you?",
      note: "Other sessions were signed out. If you did not change the email, contact the administrator of this tAI-Boards instance.",
    },
    ru: {
      subject: "Email аккаунта tAI-Boards изменён",
      title: "Email изменён",
      subtitle: (newEmail) =>
        `Теперь email аккаунта — ${newEmail}. Входите с новым адресом.`,
      noteTitle: "Это были не вы?",
      note: "Остальные сессии завершены. Если вы не меняли email, обратитесь к администратору этого экземпляра tAI-Boards.",
    },
  },
  "admin-changed": {
    en: {
      subject: "An administrator changed the email of your tAI-Boards account",
      title: "An administrator changed the email",
      subtitle: (newEmail) =>
        `An administrator of this tAI-Boards instance set the account's email to ${newEmail}. Every session was signed out. Sign in with the new address.`,
      noteTitle: "Didn't ask for this?",
      note: "Contact the administrator of this tAI-Boards instance.",
    },
    ru: {
      subject: "Администратор изменил email аккаунта tAI-Boards",
      title: "Администратор изменил email",
      subtitle: (newEmail) =>
        `Администратор этого экземпляра tAI-Boards сменил email аккаунта на ${newEmail}. Все сессии завершены. Входите с новым адресом.`,
      noteTitle: "Вы об этом не просили?",
      note: "Обратитесь к администратору этого экземпляра tAI-Boards.",
    },
  },
  "not-me": {
    en: {
      subject: "Change the password of your tAI-Boards account",
      title: "The email change was stopped",
      subtitle: () =>
        "The request was removed, passkeys and API keys added since it were deleted, and every session was signed out.",
      noteTitle: "Change your password",
      note: "Whoever asked for the change may know your password. Reset it now; the link goes to this address.",
      cta: "Reset the password",
    },
    ru: {
      subject: "Смените пароль аккаунта tAI-Boards",
      title: "Смена email остановлена",
      subtitle: () =>
        "Запрос удалён, ключи входа и API-ключи, добавленные после него, удалены, все сессии завершены.",
      noteTitle: "Смените пароль",
      note: "Тот, кто запросил смену, возможно, знает пароль. Сбросьте его сейчас: ссылка придёт на этот адрес.",
      cta: "Сбросить пароль",
    },
  },
};

export function emailChangeNoticeSubject(
  kind: EmailChangeNoticeKind,
  locale?: string | null,
) {
  return messages[kind][resolveEmailLocale(locale)].subject;
}

const EmailChangeNoticeEmail = ({
  kind,
  newEmail = "",
  resetLink,
  locale,
  email,
  instance,
  requestedAt,
  device,
}: EmailChangeNoticeEmailProps) => {
  const emailLocale = resolveEmailLocale(locale);
  const copy = messages[kind][emailLocale];

  return (
    <EmailShell
      title={copy.title}
      preview={copy.subtitle(newEmail)}
      lang={emailHtmlLang(emailLocale)}
    >
      <EmailIntro title={copy.title} subtitle={copy.subtitle(newEmail)} />
      {copy.cta && resetLink ? (
        <EmailButton href={resetLink} icon="key-round-light">
          {copy.cta}
        </EmailButton>
      ) : null}
      <RequestDetails
        locale={emailLocale}
        email={email}
        instance={instance}
        requestedAt={requestedAt}
        device={device}
      />
      <EmailNote title={copy.noteTitle}>{copy.note}</EmailNote>
      <EmailFooter
        title={copy.title}
        reason={
          email
            ? emailChangeAccountReason[emailLocale](email, instance)
            : undefined
        }
        links={footerLinks(emailLocale)}
      />
    </EmailShell>
  );
};

EmailChangeNoticeEmail.PreviewProps = {
  kind: "changed",
  newEmail: "m***@example.com",
  locale: "en-US",
  email: "maya@example.com",
  instance: "cloud.kaneo.app",
  requestedAt: "2026-12-01T14:12:00.000Z",
} as EmailChangeNoticeEmailProps;

export default EmailChangeNoticeEmail;
