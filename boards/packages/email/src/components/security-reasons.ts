import type { EmailLocale } from "../templates/resolve-locale";

type Reason = (email: string, instance?: string) => string;

export const signInReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "tAI-Boards") =>
    `Sent to ${email} because someone asked to sign in to ${instance}.`,
  ru: (email, instance = "tAI-Boards") =>
    `Отправлено на ${email}: кто-то запросил вход в ${instance}.`,
};

export const passwordResetReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "tAI-Boards") =>
    `Sent to ${email} because someone asked to reset the password on ${instance}.`,
  ru: (email, instance = "tAI-Boards") =>
    `Отправлено на ${email}: кто-то запросил сброс пароля в ${instance}.`,
};

export const reauthReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "tAI-Boards") =>
    `Sent to ${email} because someone signed in as you on ${instance} asked to confirm it's you.`,
  ru: (email, instance = "tAI-Boards") =>
    `Отправлено на ${email}: тот, кто вошёл в ${instance} под этим аккаунтом, запросил подтверждение.`,
};

// TB-31 R-6: the passkey email goes to the account's address, not to one a
// person typed: it says so.
export const passkeyAddedReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "tAI-Boards") =>
    `Sent to ${email} because a passkey was added to your account on ${instance}.`,
  ru: (email, instance = "tAI-Boards") =>
    `Отправлено на ${email}: к аккаунту в ${instance} добавлен ключ входа.`,
};

// TB-31 R-3: the password was changed from the profile.
export const passwordChangedReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "tAI-Boards") =>
    `Sent to ${email} because the password of your account on ${instance} was changed.`,
  ru: (email, instance = "tAI-Boards") =>
    `Отправлено на ${email}: пароль аккаунта в ${instance} изменён.`,
};

// TB-31 R-4: the email change. The new address gets the email because
// someone typed it; the current one because it is the account's address.
export const emailChangeNewReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "tAI-Boards") =>
    `Sent to ${email} because someone asked to use this address for an account on ${instance}.`,
  ru: (email, instance = "tAI-Boards") =>
    `Отправлено на ${email}: кто-то указал этот адрес как новый email аккаунта в ${instance}.`,
};

export const emailChangeAccountReason: Record<EmailLocale, Reason> = {
  en: (email, instance = "tAI-Boards") =>
    `Sent to ${email} because the email of your account on ${instance} is being changed.`,
  ru: (email, instance = "tAI-Boards") =>
    `Отправлено на ${email}: email аккаунта в ${instance} меняется.`,
};
