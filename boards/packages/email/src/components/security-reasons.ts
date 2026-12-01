import type { EmailLocale } from "../templates/resolve-locale";

type Reason = (email: string, instance?: string) => string;

export const signInReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "Kaneo") =>
    `Sent to ${email} because someone asked to sign in to ${instance}.`,
  de: (email, instance = "Kaneo") =>
    `Gesendet an ${email}, weil jemand eine Anmeldung bei ${instance} angefordert hat.`,
  vi: (email, instance = "Kaneo") =>
    `Đã gửi đến ${email} vì có người yêu cầu đăng nhập vào ${instance}.`,
  ja: (email, instance = "Kaneo") =>
    `${instance} へのサインインがリクエストされたため、${email} に送信しました。`,
  "zh-tw": (email, instance = "Kaneo") =>
    `因為有人要求登入 ${instance}，所以寄送至 ${email}。`,
  ru: (email, instance = "Kaneo") =>
    `Отправлено на ${email}: кто-то запросил вход в ${instance}.`,
};

export const passwordResetReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "Kaneo") =>
    `Sent to ${email} because someone asked to reset the password on ${instance}.`,
  de: (email, instance = "Kaneo") =>
    `Gesendet an ${email}, weil jemand bei ${instance} das Zurücksetzen des Passworts angefordert hat.`,
  vi: (email, instance = "Kaneo") =>
    `Đã gửi đến ${email} vì có người yêu cầu đặt lại mật khẩu trên ${instance}.`,
  ja: (email, instance = "Kaneo") =>
    `${instance} でパスワードのリセットがリクエストされたため、${email} に送信しました。`,
  "zh-tw": (email, instance = "Kaneo") =>
    `因為有人要求在 ${instance} 重設密碼，所以寄送至 ${email}。`,
  ru: (email, instance = "Kaneo") =>
    `Отправлено на ${email}: кто-то запросил сброс пароля в ${instance}.`,
};

export const reauthReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "Kaneo") =>
    `Sent to ${email} because someone signed in as you on ${instance} asked to confirm it's you.`,
  de: (email, instance = "Kaneo") =>
    `Gesendet an ${email}, weil jemand, der bei ${instance} als du angemeldet ist, eine Bestätigung angefordert hat.`,
  vi: (email, instance = "Kaneo") =>
    `Đã gửi đến ${email} vì có người đang đăng nhập bằng tài khoản của bạn trên ${instance} yêu cầu xác nhận danh tính.`,
  ja: (email, instance = "Kaneo") =>
    `${instance} にあなたとしてサインインしている人が本人確認をリクエストしたため、${email} に送信しました。`,
  "zh-tw": (email, instance = "Kaneo") =>
    `因為有人以你的身分登入 ${instance} 並要求確認身分，所以寄送至 ${email}。`,
  ru: (email, instance = "Kaneo") =>
    `Отправлено на ${email}: тот, кто вошёл в ${instance} под этим аккаунтом, запросил подтверждение.`,
};

// TB-31 R-6: the passkey email goes to the account's address, not to one a
// person typed: it says so.
export const passkeyAddedReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "Kaneo") =>
    `Sent to ${email} because a passkey was added to your account on ${instance}.`,
  de: (email, instance = "Kaneo") =>
    `Gesendet an ${email}, weil deinem Konto bei ${instance} ein Passkey hinzugefügt wurde.`,
  vi: (email, instance = "Kaneo") =>
    `Đã gửi đến ${email} vì một khóa truy cập đã được thêm vào tài khoản của bạn trên ${instance}.`,
  ja: (email, instance = "Kaneo") =>
    `${instance} のあなたのアカウントにパスキーが追加されたため、${email} に送信しました。`,
  "zh-tw": (email, instance = "Kaneo") =>
    `因為你在 ${instance} 的帳號新增了通行金鑰，所以寄送至 ${email}。`,
  ru: (email, instance = "Kaneo") =>
    `Отправлено на ${email}: к аккаунту в ${instance} добавлен ключ входа.`,
};

// TB-31 R-4: the email change. The new address gets the email because
// someone typed it; the current one because it is the account's address.
export const emailChangeNewReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "Kaneo") =>
    `Sent to ${email} because someone asked to use this address for an account on ${instance}.`,
  de: (email, instance = "Kaneo") =>
    `Gesendet an ${email}, weil jemand diese Adresse für ein Konto bei ${instance} verwenden möchte.`,
  vi: (email, instance = "Kaneo") =>
    `Đã gửi đến ${email} vì có người muốn dùng địa chỉ này cho một tài khoản trên ${instance}.`,
  ja: (email, instance = "Kaneo") =>
    `${instance} のアカウントでこのアドレスを使うリクエストがあったため、${email} に送信しました。`,
  "zh-tw": (email, instance = "Kaneo") =>
    `因為有人要求在 ${instance} 的帳號使用此地址，所以寄送至 ${email}。`,
  ru: (email, instance = "Kaneo") =>
    `Отправлено на ${email}: кто-то указал этот адрес как новый email аккаунта в ${instance}.`,
};

export const emailChangeAccountReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "Kaneo") =>
    `Sent to ${email} because the email of your account on ${instance} is being changed.`,
  de: (email, instance = "Kaneo") =>
    `Gesendet an ${email}, weil die E-Mail-Adresse deines Kontos bei ${instance} geändert wird.`,
  vi: (email, instance = "Kaneo") =>
    `Đã gửi đến ${email} vì email của tài khoản bạn trên ${instance} đang được thay đổi.`,
  ja: (email, instance = "Kaneo") =>
    `${instance} のアカウントのメールアドレスが変更されるため、${email} に送信しました。`,
  "zh-tw": (email, instance = "Kaneo") =>
    `因為你在 ${instance} 的帳號電子郵件正在變更，所以寄送至 ${email}。`,
  ru: (email, instance = "Kaneo") =>
    `Отправлено на ${email}: email аккаунта в ${instance} меняется.`,
};
