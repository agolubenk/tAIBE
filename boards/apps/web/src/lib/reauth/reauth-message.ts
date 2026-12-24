import { PASSKEY_ERRORS, REAUTH_ERRORS } from "@kaneo/permissions";
import type { ReauthReply } from "./reauth-api";

type Failure = Extract<ReauthReply, { ok: false }>;

export type ReauthMessage = {
  key: `auth:reauth.errors.${string}`;
  values?: Record<string, number>;
  // CODE_EXPIRED: the code field is cleared and «send a new code» is offered.
  codeGone?: true;
};

// The longest wait still shown in seconds (TB-276).
const SECONDS_LIMIT = 120;

const BY_CODE: Record<string, ReauthMessage> = {
  [REAUTH_ERRORS.invalidPassword]: {
    key: "auth:reauth.errors.invalidPassword",
  },
  [REAUTH_ERRORS.invalidCode]: { key: "auth:reauth.errors.invalidCode" },
  [REAUTH_ERRORS.codeExpired]: {
    key: "auth:reauth.errors.codeExpired",
    codeGone: true,
  },
  [REAUTH_ERRORS.methodUnavailable]: {
    key: "auth:reauth.errors.methodUnavailable",
  },
  [REAUTH_ERRORS.emailDeliveryFailed]: {
    key: "auth:reauth.errors.emailDeliveryFailed",
  },
  [REAUTH_ERRORS.impersonated]: { key: "auth:reauth.errors.impersonated" },
  // R-6: the key of another account; the session lives on.
  [REAUTH_ERRORS.userMismatch]: { key: "auth:reauth.errors.userMismatch" },
  // R-6, 401: a key without a PIN or biometrics. Not «signed out».
  [PASSKEY_ERRORS.userVerificationRequired]: {
    key: "auth:reauth.errors.userVerificationRequired",
  },
  // The plugin's other 401s on a key: the session is alive, it is the key.
  PASSKEY_NOT_FOUND: { key: "auth:reauth.errors.passkeyNotFound" },
  AUTHENTICATION_FAILED: { key: "auth:reauth.errors.failed" },
};

/** The text under the field for a failed try (TB-31 R-5, R-8). */
export function reauthMessage(failure: Failure): ReauthMessage {
  if (failure.status === 0) return { key: "auth:reauth.errors.offline" };
  if (failure.status === 429) {
    if (!failure.retryAfter) return { key: "auth:reauth.errors.rateLimited" };
    // From two minutes a number of seconds is hard to read («через 3412 с»),
    // so the text switches to whole minutes, rounded up (TB-276).
    if (failure.retryAfter >= SECONDS_LIMIT) {
      return {
        key: "auth:reauth.errors.rateLimitedForMinutes",
        values: { minutes: Math.ceil(failure.retryAfter / 60) },
      };
    }
    return {
      key: "auth:reauth.errors.rateLimitedFor",
      values: { seconds: failure.retryAfter },
    };
  }
  const known = BY_CODE[failure.code];
  if (known) return known;
  if (failure.status === 401) return { key: "auth:reauth.errors.signedOut" };
  return { key: "auth:reauth.errors.failed" };
}
