import { isSmtpConfigured } from "@kaneo/email";
import {
  EMAIL_CHANGE_ERRORS,
  EMAIL_CHANGE_ROUTES,
  type EmailChangeConfirmed,
  type EmailChangeDenied,
  type EmailChangeError,
  type EmailChangeStatus,
} from "@kaneo/permissions";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  sessionMiddleware,
} from "better-auth/api";
import * as z from "zod";
import { isAgentEmail } from "../agent-identity/agent-naming";
import { revokeSessionConnections, revokeUserConnections } from "../ws";
import {
  confirmEmailChange,
  denyEmailChange,
  inspectEmailChange,
} from "./link-steps";
import { sendChanged, sendConfirmStep, sendNotMe } from "./notify";
import {
  cancelEmailChange,
  emailChangeRequest,
  type SendResult,
  resendEmailChange,
  startEmailChange,
} from "./session-steps";

// TB-31 R-4: a person changes the account email. Spec:
// docs/impl/impl-tb119-profile-login.md, R-4. `start` needs a fresh session
// (reauth/guard.ts); API keys are refused on all of these routes
// (utils/api-key-auth-routes.ts); limits per IP — utils/auth-rate-limit.ts.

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
};

function changeError(status: Status, code: EmailChangeError) {
  return new APIError(status, { code, message: MESSAGES[code] });
}

type SessionCtx = { context: { session: unknown } };
type Signed = {
  session: { id: string };
  user: { id: string; email: string };
};
const signedIn = (ctx: SessionCtx) => ctx.context.session as Signed;

const TokenBody = z.object({ token: z.string().max(256) });
const Email = z.email().max(254);

/** 202 for "sent" and "silent" alike: the answer tells nothing of the address. */
function accepted(
  result: SendResult,
  clientUrl: string,
  headers: Headers | null | undefined,
) {
  if (result.kind === "too-many")
    throw changeError("TOO_MANY_REQUESTS", EMAIL_CHANGE_ERRORS.tooMany);
  if (result.kind === "no-request")
    throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.noRequest);
  if (result.kind === "sent") sendConfirmStep(result.send, clientUrl, headers);
}

export const emailChangePlugin = ({ clientUrl }: { clientUrl: string }) =>
  ({
    id: "tb-email-change",
    endpoints: {
      tbEmailChangeStatus: createAuthEndpoint(
        EMAIL_CHANGE_ROUTES.status,
        { method: "GET", use: [sessionMiddleware] },
        async (ctx) => {
          const { user } = signedIn(ctx);
          const status: EmailChangeStatus = {
            available: isSmtpConfigured(),
            request: await emailChangeRequest(user.id),
          };
          return ctx.json(status);
        },
      ),
      tbEmailChangeStart: createAuthEndpoint(
        EMAIL_CHANGE_ROUTES.start,
        {
          method: "POST",
          body: z.object({ newEmail: z.string().max(320) }),
          use: [sessionMiddleware],
        },
        async (ctx) => {
          const { session, user } = signedIn(ctx);
          if (!isSmtpConfigured())
            throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.unavailable);
          const newEmail = ctx.body.newEmail.trim().toLowerCase();
          if (!Email.safeParse(newEmail).success)
            throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.invalidEmail);
          if (isAgentEmail(newEmail))
            throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.reservedEmail);
          if (newEmail === user.email.trim().toLowerCase())
            throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.sameEmail);
          const result = await startEmailChange({
            userId: user.id,
            sessionId: session.id,
            newEmail,
          });
          accepted(result, clientUrl, ctx.request?.headers ?? ctx.headers);
          ctx.setStatus(202);
          return ctx.json({ status: "accepted" as const });
        },
      ),
      tbEmailChangeResend: createAuthEndpoint(
        EMAIL_CHANGE_ROUTES.resend,
        { method: "POST", body: z.object({}), use: [sessionMiddleware] },
        async (ctx) => {
          const { user } = signedIn(ctx);
          if (!isSmtpConfigured())
            throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.unavailable);
          const result = await resendEmailChange(user.id);
          accepted(result, clientUrl, ctx.request?.headers ?? ctx.headers);
          ctx.setStatus(202);
          return ctx.json({ status: "accepted" as const });
        },
      ),
      tbEmailChangeCancel: createAuthEndpoint(
        EMAIL_CHANGE_ROUTES.cancel,
        { method: "POST", body: z.object({}), use: [sessionMiddleware] },
        async (ctx) => {
          await cancelEmailChange(signedIn(ctx).user.id);
          return ctx.json({ status: true as const });
        },
      ),
      tbEmailChangeInspect: createAuthEndpoint(
        EMAIL_CHANGE_ROUTES.inspect,
        { method: "POST", body: TokenBody },
        async (ctx) => {
          const found = await inspectEmailChange(ctx.body.token);
          if (!found)
            throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.linkInvalid);
          return ctx.json(found);
        },
      ),
      tbEmailChangeConfirm: createAuthEndpoint(
        EMAIL_CHANGE_ROUTES.confirm,
        { method: "POST", body: TokenBody },
        async (ctx) => {
          const headers = ctx.request?.headers ?? ctx.headers;
          const result = await confirmEmailChange(ctx.body.token);
          if (result.kind === "invalid")
            throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.linkInvalid);
          if (result.kind === "taken")
            throw changeError("CONFLICT", EMAIL_CHANGE_ERRORS.emailTaken);
          let body: EmailChangeConfirmed;
          if (result.kind === "new-confirmed") {
            sendConfirmStep(result.send, clientUrl, headers);
            body = { result: "new-confirmed" };
          } else {
            await revokeSessionConnections(
              result.userId,
              result.revokedSessionIds,
              "revoked",
            );
            sendChanged({ ...result, headers });
            body = { result: "changed" };
          }
          return ctx.json(body);
        },
      ),
      tbEmailChangeDeny: createAuthEndpoint(
        EMAIL_CHANGE_ROUTES.deny,
        { method: "POST", body: TokenBody },
        async (ctx) => {
          const result = await denyEmailChange(ctx.body.token);
          if (result.kind === "invalid")
            throw changeError("BAD_REQUEST", EMAIL_CHANGE_ERRORS.linkInvalid);
          let body: EmailChangeDenied;
          if (result.kind === "not-my-request") {
            body = { result: "not-my-request" };
          } else {
            await Promise.all(
              [result.userId, ...result.agentIds].map((id) =>
                revokeUserConnections(id),
              ),
            );
            sendNotMe({
              ...result,
              clientUrl,
              headers: ctx.request?.headers ?? ctx.headers,
            });
            body = { result: "not-me" };
          }
          return ctx.json(body);
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
