// TB-31 R-4, a person changes the account email: the contract between the
// API (apps/api/src/email-change/) and the web. Spec:
// docs/impl/impl-tb119-profile-login.md, R-4 and R-8.

// The profile asks with a signed-in session; `start` also needs a fresh one
// (R-5). The link from an email needs no session: the token is the proof.
export const EMAIL_CHANGE_ROUTES = {
  status: "/tb/email-change/status",
  start: "/tb/email-change/start",
  resend: "/tb/email-change/resend",
  cancel: "/tb/email-change/cancel",
  inspect: "/tb/email-change/inspect",
  confirm: "/tb/email-change/confirm",
  deny: "/tb/email-change/deny",
} as const;

// The page that opens the link: `${EMAIL_CHANGE_PAGE}#t=<token>`.
export const EMAIL_CHANGE_PAGE = "/account/email-change";

// A request and its address reserve live this long from the start.
export const EMAIL_CHANGE_TTL_HOURS = 24;

// Starts and «Send again» of one user, together, per hour (R-8).
export const EMAIL_CHANGE_MAX_PER_HOUR = 3;

export const EMAIL_CHANGE_ERRORS = {
  // 400 on start: not an email address.
  invalidEmail: "INVALID_EMAIL",
  // 400 on start: the address is in the agents' domain.
  reservedEmail: "RESERVED_EMAIL",
  // 400 on start: the address is the account's own.
  sameEmail: "EMAIL_CHANGE_SAME_EMAIL",
  // 400 on start: the server has no SMTP, so no email can confirm a change.
  unavailable: "EMAIL_CHANGE_UNAVAILABLE",
  // 429 on start and resend: EMAIL_CHANGE_MAX_PER_HOUR in the last hour.
  tooMany: "EMAIL_CHANGE_TOO_MANY",
  // 400 on resend: the user has no live request.
  noRequest: "EMAIL_CHANGE_NO_REQUEST",
  // 400 on the link routes: the token is wrong, used, of an old step or
  // expired. One code for all, so a link tells nothing about the account.
  linkInvalid: "EMAIL_CHANGE_LINK_INVALID",
  // 409 on the last step: another account took the address meanwhile.
  emailTaken: "EMAIL_CHANGE_EMAIL_TAKEN",
  // 400 on /admin/update-user (R-9): an administrator changes the own email
  // in the profile, with the confirmations, not in the users panel.
  ownViaProfile: "EMAIL_CHANGE_OWN_VIA_PROFILE",
  // 400 on /admin/update-user (R-9, TB-293): the address is reserved by
  // another user's live email-change request (R-4).
  reserved: "EMAIL_CHANGE_EMAIL_RESERVED",
} as const;
export type EmailChangeError =
  (typeof EMAIL_CHANGE_ERRORS)[keyof typeof EMAIL_CHANGE_ERRORS];

// "new" — waits for the new address; "old" — the new one is confirmed and
// the change waits for the current address.
export type EmailChangeStep = "new" | "old";

// GET status: what the profile shows. The new address in full: its owner
// must see a typo (R-4, «Строка заявки в профиле»).
export type EmailChangeStatus = {
  available: boolean;
  request: {
    step: EmailChangeStep;
    newEmail: string;
    expiresAt: string;
  } | null;
};

// POST inspect: what the page shows before a button is pressed. No change.
// The old address is masked: the page can be open on a shared computer.
export type EmailChangeInspect = {
  step: EmailChangeStep;
  maskedOld: string;
  newEmail: string;
  expiresAt: string;
};

// POST confirm: "new" — the new address is confirmed, the current one gets
// its email; "changed" — the account has the new address now.
export type EmailChangeConfirmed = { result: "new-confirmed" | "changed" };

// POST deny: «This isn't my request» (link of the new address) or «This
// wasn't me» (link of the current address: keys and sessions are revoked).
export type EmailChangeDenied = { result: "not-my-request" | "not-me" };

// The deny link differs from the confirm link only by this hint after the
// token: `#t=<token>&a=deny`. The page may put the deny button first; the
// token alone decides what may happen.
export const EMAIL_CHANGE_DENY_HINT = "a=deny";

/**
 * «n***@example.com»: the first character of the local part, then the
 * domain. The old address on the link page and the new one in the email to
 * the old address are shown so: the page can be open on a shared computer.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}
