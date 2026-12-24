import { PASSKEY_ERRORS } from "@kaneo/permissions";
import { APIError } from "better-auth/api";

const FLAGS_BYTE = 32; // after the SHA-256 of rpID (WebAuthn §6.1)
const FLAG_UV = 0x04;

/**
 * True when the browser's answer itself says the key was used without a PIN
 * or biometrics. The data is not verified here, so it only refuses, never
 * admits. An answer without `authenticatorData` (an old browser on
 * registration) or a malformed one goes on to the plugin's own checks.
 */
export function admitsNoUserVerification(body: unknown): boolean {
  const data = (
    body as { response?: { response?: { authenticatorData?: unknown } } } | null
  )?.response?.response?.authenticatorData;
  if (typeof data !== "string") return false;
  const flags = Buffer.from(data, "base64url")[FLAGS_BYTE];
  return flags !== undefined && (flags & FLAG_UV) === 0;
}

/**
 * TB-330: since 1.7.16 the plugin refuses such a key before our
 * `afterVerification`, with a general code. This keeps the code the web has a
 * text for («use the PIN or biometrics»).
 */
export function assertUserVerification(
  body: unknown,
  status: "BAD_REQUEST" | "UNAUTHORIZED",
): void {
  if (!admitsNoUserVerification(body)) return;
  throw new APIError(status, {
    code: PASSKEY_ERRORS.userVerificationRequired,
    message: "Use the key with its PIN or biometrics.",
  });
}
