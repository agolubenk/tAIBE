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
  de: "Button funktioniert nicht? Füge diesen Link in deinen Browser ein:",
  vi: "Nút không hoạt động? Dán liên kết này vào trình duyệt:",
  ja: "ボタンが機能しない場合は、このリンクをブラウザに貼り付けてください：",
  "zh-tw": "按鈕無法使用？請將此連結貼到瀏覽器：",
  ru: "Кнопка не работает? Вставьте эту ссылку в браузер:",
} as const;

const lifetime = {
  en: (hours: number) => `The links work for ${hours} hours.`,
  de: (hours: number) => `Die Links gelten ${hours} Stunden.`,
  vi: (hours: number) => `Các liên kết có hiệu lực trong ${hours} giờ.`,
  ja: (hours: number) => `リンクの有効期限は${hours}時間です。`,
  "zh-tw": (hours: number) => `連結在 ${hours} 小時內有效。`,
  ru: (hours: number) => `Ссылки действуют ${hours} ч.`,
} as const;

const messages: Record<"new" | "old", Record<keyof typeof fallback, Copy>> = {
  new: {
    en: {
      subject: "Confirm the new email for your Kaneo account",
      title: "Confirm the new email",
      subtitle: (target) =>
        `Someone asked to use ${target} as the email of a Kaneo account. Confirm it if it was you. The account keeps its current email until that address confirms too.`,
      cta: "Confirm",
      denyTitle: "Not your request?",
      deny: "Then open the link below: the request is removed and this address is not used.",
      denyLabel: "This isn't my request:",
    },
    de: {
      subject: "Bestätige die neue E-Mail-Adresse deines Kaneo-Kontos",
      title: "Neue E-Mail-Adresse bestätigen",
      subtitle: (target) =>
        `Jemand möchte ${target} als E-Mail-Adresse eines Kaneo-Kontos verwenden. Bestätige es, wenn du das warst. Das Konto behält seine aktuelle Adresse, bis auch diese bestätigt.`,
      cta: "Bestätigen",
      denyTitle: "Nicht deine Anfrage?",
      deny: "Dann öffne den Link unten: Die Anfrage wird entfernt und diese Adresse nicht verwendet.",
      denyLabel: "Das ist nicht meine Anfrage:",
    },
    vi: {
      subject: "Xác nhận email mới cho tài khoản Kaneo",
      title: "Xác nhận email mới",
      subtitle: (target) =>
        `Có người muốn dùng ${target} làm email của một tài khoản Kaneo. Hãy xác nhận nếu đó là bạn. Tài khoản giữ email hiện tại cho đến khi địa chỉ đó cũng xác nhận.`,
      cta: "Xác nhận",
      denyTitle: "Không phải yêu cầu của bạn?",
      deny: "Hãy mở liên kết bên dưới: yêu cầu bị xóa và địa chỉ này không được dùng.",
      denyLabel: "Đây không phải yêu cầu của tôi:",
    },
    ja: {
      subject: "Kaneo アカウントの新しいメールアドレスを確認してください",
      title: "新しいメールアドレスの確認",
      subtitle: (target) =>
        `${target} を Kaneo アカウントのメールアドレスにするリクエストがありました。ご自身の場合は確認してください。現在のアドレスでも確認されるまで、アカウントは現在のメールアドレスのままです。`,
      cta: "確認する",
      denyTitle: "心当たりがない場合",
      deny: "下のリンクを開いてください。リクエストは削除され、このアドレスは使われません。",
      denyLabel: "自分のリクエストではない：",
    },
    "zh-tw": {
      subject: "確認你 Kaneo 帳號的新電子郵件",
      title: "確認新的電子郵件",
      subtitle: (target) =>
        `有人要求將 ${target} 設為 Kaneo 帳號的電子郵件。如果是你，請確認。在目前的地址也確認之前，帳號會保留目前的電子郵件。`,
      cta: "確認",
      denyTitle: "不是你的要求？",
      deny: "請開啟下方連結：要求會被移除，這個地址不會被使用。",
      denyLabel: "這不是我的要求：",
    },
    ru: {
      subject: "Подтвердите новый адрес для аккаунта Kaneo",
      title: "Подтвердите новый адрес",
      subtitle: (target) =>
        `Кто-то указал ${target} как email аккаунта Kaneo. Если это были вы, подтвердите. Email аккаунта не изменится, пока смену не подтвердят и с текущего адреса.`,
      cta: "Подтвердить",
      denyTitle: "Вы этого не запрашивали?",
      deny: "Тогда откройте ссылку ниже: запрос удалится, и этот адрес не будет использован.",
      denyLabel: "Это не мой запрос:",
    },
  },
  old: {
    en: {
      subject: "Confirm the email change of your Kaneo account",
      title: "Confirm the email change",
      subtitle: (target) =>
        `The new address ${target} is confirmed. Confirm the change here, and the account signs in with the new address. Other sessions are signed out.`,
      cta: "Confirm the change",
      denyTitle: "Wasn't you?",
      deny: "Then open the link below: the change is stopped, passkeys and API keys added since the request are removed, and every session is signed out. Then change your password.",
      denyLabel: "This wasn't me:",
    },
    de: {
      subject: "Bestätige die Änderung der E-Mail-Adresse deines Kaneo-Kontos",
      title: "Änderung der E-Mail-Adresse bestätigen",
      subtitle: (target) =>
        `Die neue Adresse ${target} ist bestätigt. Bestätige die Änderung hier, dann meldet sich das Konto mit der neuen Adresse an. Andere Sitzungen werden abgemeldet.`,
      cta: "Änderung bestätigen",
      denyTitle: "Warst du das nicht?",
      deny: "Dann öffne den Link unten: Die Änderung wird gestoppt, seit der Anfrage hinzugefügte Passkeys und API-Schlüssel werden entfernt und alle Sitzungen abgemeldet. Ändere danach dein Passwort.",
      denyLabel: "Das war ich nicht:",
    },
    vi: {
      subject: "Xác nhận thay đổi email của tài khoản Kaneo",
      title: "Xác nhận thay đổi email",
      subtitle: (target) =>
        `Địa chỉ mới ${target} đã được xác nhận. Xác nhận thay đổi tại đây, tài khoản sẽ đăng nhập bằng địa chỉ mới. Các phiên khác sẽ bị đăng xuất.`,
      cta: "Xác nhận thay đổi",
      denyTitle: "Không phải bạn?",
      deny: "Hãy mở liên kết bên dưới: thay đổi bị dừng, các khóa truy cập và khóa API thêm sau yêu cầu bị xóa và mọi phiên bị đăng xuất. Sau đó hãy đổi mật khẩu.",
      denyLabel: "Không phải tôi:",
    },
    ja: {
      subject: "Kaneo アカウントのメールアドレス変更を確認してください",
      title: "メールアドレス変更の確認",
      subtitle: (target) =>
        `新しいアドレス ${target} は確認済みです。ここで変更を確認すると、アカウントは新しいアドレスでサインインします。ほかのセッションはサインアウトされます。`,
      cta: "変更を確認する",
      denyTitle: "心当たりがない場合",
      deny: "下のリンクを開いてください。変更は中止され、リクエスト以降に追加されたパスキーと API キーは削除され、すべてのセッションがサインアウトされます。その後パスワードを変更してください。",
      denyLabel: "心当たりがない：",
    },
    "zh-tw": {
      subject: "確認你 Kaneo 帳號的電子郵件變更",
      title: "確認電子郵件變更",
      subtitle: (target) =>
        `新地址 ${target} 已確認。在這裡確認變更後，帳號會以新地址登入，其他工作階段會被登出。`,
      cta: "確認變更",
      denyTitle: "不是你？",
      deny: "請開啟下方連結：變更會停止，要求之後新增的通行金鑰與 API 金鑰會被移除，所有工作階段都會登出。之後請變更密碼。",
      denyLabel: "不是我：",
    },
    ru: {
      subject: "Подтвердите смену email аккаунта Kaneo",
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
