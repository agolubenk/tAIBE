import type { Context, Next } from "hono";
import { ApiError } from "../errors/api-error";
import {
  assertGuardRunsRoute,
  assertKeyAccessAllowsMethod,
  guardRunsOnly,
  isGuardRunsAccess,
  requestKeyAccess,
} from "./api-key-access";
import {
  type ApiKeyWorkspaceScope,
  isWorkspaceScoped,
  requestWorkspaceScope,
  scopeAllowsWorkspace,
} from "./api-key-workspace-scope";
import { apiKeyMayCallAuth } from "./api-key-auth-routes";
import {
  ORGANIZATION_LIST_PATH,
  scopedKeyMayCall,
} from "./scoped-api-key-routes";

function outOfScope(scope?: ApiKeyWorkspaceScope) {
  // A damaged stored metadata is a server-side problem; name it instead of
  // passing it off as an ordinary workspace limit.
  if (scope?.kind === "invalid") {
    return new ApiError(403, {
      message:
        "This API key has damaged metadata — reissue the key in settings",
      code: "API_KEY_METADATA_INVALID",
    });
  }
  return new ApiError(403, {
    message: "This API key is limited to one workspace",
    code: "API_KEY_WORKSPACE_SCOPE",
  });
}

// Runs after authenticateApiRequest on the regular API routes.
export async function scopedApiKeyGuard(c: Context, next: Next) {
  // TB-96: a read-only key, scoped or not, only reads. The check runs first,
  // so every write by such a key answers API_KEY_READ_ONLY.
  const access = requestKeyAccess(c);
  if (isGuardRunsAccess(access)) {
    // A2: one route, only in the key's own workspace; a key without one gets
    // nothing. Another workspace is 403 here, before workspaceAccess would
    // answer 404 (rule 7); no lookup, so the answer tells nothing about it.
    const scope = requestWorkspaceScope(c);
    const workspaceId = assertGuardRunsRoute(c.req.method, c.req.path);
    if (
      !isWorkspaceScoped(scope) ||
      !scopeAllowsWorkspace(scope, workspaceId)
    ) {
      throw guardRunsOnly();
    }
  } else {
    assertKeyAccessAllowsMethod(access, c.req.method);
  }
  const scope = requestWorkspaceScope(c);
  if (isWorkspaceScoped(scope) && !scopedKeyMayCall(c.req.method, c.req.path)) {
    throw outOfScope(scope);
  }
  return next();
}

// Better Auth routes see the key only as a session, so the check runs on the
// verified key before the request reaches the auth handler.
export function assertScopedKeyAuthRoute(
  scope: ApiKeyWorkspaceScope,
  method: string,
  path: string,
): void {
  if (isWorkspaceScoped(scope) && !apiKeyMayCallAuth(method, path)) {
    throw outOfScope(scope);
  }
}

// The organization list is the one auth response that lists workspaces.
export async function limitAuthResponseToScope(
  scope: ApiKeyWorkspaceScope,
  path: string,
  response: Response,
): Promise<Response> {
  if (
    !isWorkspaceScoped(scope) ||
    path.replace(/\/$/, "") !== ORGANIZATION_LIST_PATH ||
    !response.ok
  ) {
    return response;
  }
  const body: unknown = await response.json();
  const visible = Array.isArray(body)
    ? body.filter(
        (organization: { id?: unknown }) =>
          typeof organization?.id === "string" &&
          scopeAllowsWorkspace(scope, organization.id),
      )
    : [];
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(visible), {
    status: response.status,
    headers,
  });
}
