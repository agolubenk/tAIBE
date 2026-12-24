import type { EmailChangeError } from "@kaneo/permissions";
import { APIError } from "better-auth/api";

// TB-31 R-4/R-9: the errors of the email change, one message per code.

type Status = "BAD_REQUEST" | "CONFLICT" | "TOO_MANY_REQUESTS";

const MESSAGES: Record<EmailChangeError, string> = {
  INVALID_EMAIL: "Enter an email address.",
  RESERVED_EMAIL: "This address is reserved.",
  EMAIL_CHANGE_SAME_EMAIL: "This is the account's email already.",
  EMAIL_CHANGE_UNAVAILABLE: "Email is not set up on this server.",
  EMAIL_CHANGE_TOO_MANY: "Too many emails. Try again in an hour.",
  EMAIL_CHANGE_NO_REQUEST: "There is no email change to send again.",
  EMAIL_CHANGE_LINK_INVALID: "The link is not valid any more.",
  EMAIL_CHANGE_EMAIL_TAKEN: "Another account uses this address now.",
  EMAIL_CHANGE_OWN_VIA_PROFILE: "Change your own email in your profile.",
  EMAIL_CHANGE_EMAIL_RESERVED:
    "Another user's email change reserves this address.",
};

export function changeError(status: Status, code: EmailChangeError) {
  return new APIError(status, { code, message: MESSAGES[code] });
}
