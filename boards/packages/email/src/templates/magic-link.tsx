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
import { signInReason } from "../components/security-reasons";
import { emailHtmlLang, resolveEmailLocale } from "./resolve-locale";

void React;

export type MagicLinkEmailProps = RequestContext & {
  magicLink: string;
  locale?: string | null;
};

const messages = {
  en: {
    preview: "Use it to finish signing in. It expires in 5 minutes.",
    title: "Sign in to tAI-Boards",
    subtitle:
      "Use the button below to finish signing in. The link works once and expires in 5 minutes.",
    cta: "Sign in to tAI-Boards",
    fallback: "Button not working? Paste this link into your browser:",
    ignoreTitle: "Didn't try to sign in?",
    ignore:
      "You can ignore this email. Nobody can get into your account without opening this link. tAI-Boards will never ask you to forward it.",
    footer: "tAI-Boards security email",
  },
  ru: {
    preview: "Ссылка для входа. Действует 5 минут.",
    title: "Вход в tAI-Boards",
    subtitle:
      "Нажмите кнопку ниже, чтобы завершить вход. Ссылка одноразовая и действует 5 минут.",
    cta: "Войти в tAI-Boards",
    fallback: "Кнопка не работает? Вставьте эту ссылку в браузер:",
    ignoreTitle: "Не пытались войти?",
    ignore:
      "Просто проигнорируйте это письмо. Без этой ссылки никто не войдёт в аккаунт. tAI-Boards никогда не просит её переслать.",
    footer: "Письмо безопасности tAI-Boards",
  },
} as const;

const MagicLinkEmail = ({
  magicLink,
  locale,
  email,
  instance,
  requestedAt,
  device,
}: MagicLinkEmailProps) => {
  const emailLocale = resolveEmailLocale(locale);
  const copy = messages[emailLocale];

  return (
    <EmailShell
      title={copy.title}
      preview={copy.preview}
      lang={emailHtmlLang(emailLocale)}
    >
      <EmailIntro title={copy.title} subtitle={copy.subtitle} />
      <EmailButton href={magicLink} icon="log-in-light">
        {copy.cta}
      </EmailButton>
      <FallbackLink label={copy.fallback} href={magicLink} />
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

MagicLinkEmail.PreviewProps = {
  magicLink: "https://cloud.kaneo.app/api/auth/magic-link/verify?token=example",
  locale: "en-US",
  email: "maya@example.com",
  instance: "cloud.kaneo.app",
  requestedAt: "2026-10-11T14:12:00.000Z",
  device: { browser: "Safari", os: "iPhone" },
} as MagicLinkEmailProps;

export default MagicLinkEmail;
