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

type Locale = "en" | "de" | "vi" | "ja" | "zh-tw" | "ru";

const messages: Record<EmailChangeNoticeKind, Record<Locale, Copy>> = {
  changed: {
    en: {
      subject: "The email of your Kaneo account was changed",
      title: "The email was changed",
      subtitle: (newEmail) =>
        `The account's email is now ${newEmail}. Sign in with the new address.`,
      noteTitle: "Wasn't you?",
      note: "Other sessions were signed out. If you did not change the email, contact the administrator of this Kaneo instance.",
    },
    de: {
      subject: "Die E-Mail-Adresse deines Kaneo-Kontos wurde geändert",
      title: "Die E-Mail-Adresse wurde geändert",
      subtitle: (newEmail) =>
        `Die E-Mail-Adresse des Kontos ist jetzt ${newEmail}. Melde dich mit der neuen Adresse an.`,
      noteTitle: "Warst du das nicht?",
      note: "Andere Sitzungen wurden abgemeldet. Wenn du die Adresse nicht geändert hast, wende dich an die Administration dieser Kaneo-Instanz.",
    },
    vi: {
      subject: "Email của tài khoản Kaneo đã được thay đổi",
      title: "Email đã được thay đổi",
      subtitle: (newEmail) =>
        `Email của tài khoản giờ là ${newEmail}. Hãy đăng nhập bằng địa chỉ mới.`,
      noteTitle: "Không phải bạn?",
      note: "Các phiên khác đã bị đăng xuất. Nếu bạn không đổi email, hãy liên hệ quản trị viên của máy chủ Kaneo này.",
    },
    ja: {
      subject: "Kaneo アカウントのメールアドレスが変更されました",
      title: "メールアドレスが変更されました",
      subtitle: (newEmail) =>
        `アカウントのメールアドレスは ${newEmail} になりました。新しいアドレスでサインインしてください。`,
      noteTitle: "心当たりがない場合",
      note: "ほかのセッションはサインアウトされました。変更していない場合は、この Kaneo インスタンスの管理者に連絡してください。",
    },
    "zh-tw": {
      subject: "你的 Kaneo 帳號電子郵件已變更",
      title: "電子郵件已變更",
      subtitle: (newEmail) =>
        `帳號的電子郵件現在是 ${newEmail}。請使用新地址登入。`,
      noteTitle: "不是你？",
      note: "其他工作階段已登出。如果你沒有變更電子郵件，請聯絡這個 Kaneo 執行個體的管理員。",
    },
    ru: {
      subject: "Email аккаунта Kaneo изменён",
      title: "Email изменён",
      subtitle: (newEmail) =>
        `Теперь email аккаунта — ${newEmail}. Входите с новым адресом.`,
      noteTitle: "Это были не вы?",
      note: "Остальные сессии завершены. Если вы не меняли email, обратитесь к администратору этого экземпляра Kaneo.",
    },
  },
  "admin-changed": {
    en: {
      subject: "An administrator changed the email of your Kaneo account",
      title: "An administrator changed the email",
      subtitle: (newEmail) =>
        `An administrator of this Kaneo instance set the account's email to ${newEmail}. Every session was signed out. Sign in with the new address.`,
      noteTitle: "Didn't ask for this?",
      note: "Contact the administrator of this Kaneo instance.",
    },
    de: {
      subject:
        "Ein Administrator hat die E-Mail-Adresse deines Kaneo-Kontos geändert",
      title: "Ein Administrator hat die E-Mail-Adresse geändert",
      subtitle: (newEmail) =>
        `Ein Administrator dieser Kaneo-Instanz hat die E-Mail-Adresse des Kontos auf ${newEmail} gesetzt. Alle Sitzungen wurden abgemeldet. Melde dich mit der neuen Adresse an.`,
      noteTitle: "Nicht angefragt?",
      note: "Wende dich an den Administrator dieser Kaneo-Instanz.",
    },
    vi: {
      subject: "Quản trị viên đã đổi email tài khoản Kaneo của bạn",
      title: "Quản trị viên đã đổi email",
      subtitle: (newEmail) =>
        `Quản trị viên của phiên bản Kaneo này đã đặt email của tài khoản thành ${newEmail}. Mọi phiên đã bị đăng xuất. Hãy đăng nhập bằng địa chỉ mới.`,
      noteTitle: "Bạn không yêu cầu việc này?",
      note: "Hãy liên hệ quản trị viên của phiên bản Kaneo này.",
    },
    ja: {
      subject: "管理者が Kaneo アカウントのメールアドレスを変更しました",
      title: "管理者がメールアドレスを変更しました",
      subtitle: (newEmail) =>
        `この Kaneo インスタンスの管理者が、アカウントのメールアドレスを ${newEmail} に設定しました。すべてのセッションはサインアウトされました。新しいアドレスでサインインしてください。`,
      noteTitle: "心当たりがない場合",
      note: "この Kaneo インスタンスの管理者に連絡してください。",
    },
    "zh-tw": {
      subject: "管理員已變更你 Kaneo 帳號的電子郵件",
      title: "管理員已變更電子郵件",
      subtitle: (newEmail) =>
        `這個 Kaneo 執行個體的管理員已將帳號的電子郵件設為 ${newEmail}。所有工作階段都已登出。請以新地址登入。`,
      noteTitle: "不是你要求的？",
      note: "請聯絡這個 Kaneo 執行個體的管理員。",
    },
    ru: {
      subject: "Администратор изменил email аккаунта Kaneo",
      title: "Администратор изменил email",
      subtitle: (newEmail) =>
        `Администратор этого экземпляра Kaneo сменил email аккаунта на ${newEmail}. Все сессии завершены. Входите с новым адресом.`,
      noteTitle: "Вы об этом не просили?",
      note: "Обратитесь к администратору этого экземпляра Kaneo.",
    },
  },
  "not-me": {
    en: {
      subject: "Change the password of your Kaneo account",
      title: "The email change was stopped",
      subtitle: () =>
        "The request was removed, passkeys and API keys added since it were deleted, and every session was signed out.",
      noteTitle: "Change your password",
      note: "Whoever asked for the change may know your password. Reset it now; the link goes to this address.",
      cta: "Reset the password",
    },
    de: {
      subject: "Ändere das Passwort deines Kaneo-Kontos",
      title: "Die Änderung der E-Mail-Adresse wurde gestoppt",
      subtitle: () =>
        "Die Anfrage wurde entfernt, seitdem hinzugefügte Passkeys und API-Schlüssel wurden gelöscht und alle Sitzungen abgemeldet.",
      noteTitle: "Ändere dein Passwort",
      note: "Wer die Änderung angefordert hat, kennt vielleicht dein Passwort. Setze es jetzt zurück; der Link geht an diese Adresse.",
      cta: "Passwort zurücksetzen",
    },
    vi: {
      subject: "Hãy đổi mật khẩu tài khoản Kaneo",
      title: "Thay đổi email đã bị dừng",
      subtitle: () =>
        "Yêu cầu đã bị xóa, các khóa truy cập và khóa API thêm sau đó đã bị xóa và mọi phiên đã bị đăng xuất.",
      noteTitle: "Hãy đổi mật khẩu",
      note: "Người yêu cầu thay đổi có thể biết mật khẩu của bạn. Hãy đặt lại ngay; liên kết sẽ gửi đến địa chỉ này.",
      cta: "Đặt lại mật khẩu",
    },
    ja: {
      subject: "Kaneo アカウントのパスワードを変更してください",
      title: "メールアドレスの変更を中止しました",
      subtitle: () =>
        "リクエストは削除され、それ以降に追加されたパスキーと API キーは削除され、すべてのセッションがサインアウトされました。",
      noteTitle: "パスワードを変更してください",
      note: "変更をリクエストした人はパスワードを知っている可能性があります。今すぐリセットしてください。リンクはこのアドレスに届きます。",
      cta: "パスワードをリセット",
    },
    "zh-tw": {
      subject: "請變更你 Kaneo 帳號的密碼",
      title: "電子郵件變更已停止",
      subtitle: () =>
        "要求已移除，之後新增的通行金鑰與 API 金鑰已刪除，所有工作階段都已登出。",
      noteTitle: "請變更密碼",
      note: "提出變更的人可能知道你的密碼。請立即重設；連結會寄到這個地址。",
      cta: "重設密碼",
    },
    ru: {
      subject: "Смените пароль аккаунта Kaneo",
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
