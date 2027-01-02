import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

// t-boards: R-002, AC-011. A key created with metadata { workspaceId } only
// reaches that workspace (one product). Keys without it keep the user's reach.
export type ApiKeyWorkspaceScope =
  | { kind: "all" }
  | { kind: "workspace"; workspaceId: string }
  // Metadata names a workspace but is unreadable: the key reaches nothing.
  | { kind: "invalid" };

const ALL: ApiKeyWorkspaceScope = { kind: "all" };
const INVALID: ApiKeyWorkspaceScope = { kind: "invalid" };

// One read of the stored metadata, so every consumer (metadata value, scope,
// access) works from the same decode: missing metadata, corrupted metadata,
// and a readable JSON value stay distinct.
export type ApiKeyMetadataState =
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "decoded"; value: unknown; doubleEncoded: boolean };

export function readApiKeyMetadata(raw: unknown): ApiKeyMetadataState {
  if (raw === null || raw === undefined) return { kind: "missing" };
  let value = raw;
  let depth = 0;
  // Better Auth stored some metadata double-stringified; unwrap once more.
  for (; depth < 2 && typeof value === "string"; depth++) {
    try {
      value = JSON.parse(value);
    } catch {
      return { kind: "unreadable" };
    }
  }
  return { kind: "decoded", value, doubleEncoded: depth > 1 };
}

// The decoded JSON as stored, whatever its shape; unreadable metadata is null
// instead of a thrown parse, so a key with bad metadata reaches the scope
// guard and fails closed there (its caller logs the corruption).
export function parseApiKeyMetadata(raw: unknown): unknown {
  const state = readApiKeyMetadata(raw);
  return state.kind === "decoded" ? state.value : null;
}

export function workspaceScopeFromMetadata(
  state: ApiKeyMetadataState,
): ApiKeyWorkspaceScope {
  if (state.kind === "missing") return ALL;
  if (state.kind === "unreadable") return INVALID;
  const { value } = state;
  if (value === null) return ALL;
  if (typeof value !== "object" || Array.isArray(value)) return INVALID;
  if (!("workspaceId" in value)) return ALL;
  const { workspaceId } = value as { workspaceId: unknown };
  return typeof workspaceId === "string" && workspaceId.trim() !== ""
    ? { kind: "workspace", workspaceId }
    : INVALID;
}

export function parseApiKeyWorkspaceScope(
  metadata: unknown,
): ApiKeyWorkspaceScope {
  return workspaceScopeFromMetadata(readApiKeyMetadata(metadata));
}

export function scopeAllowsWorkspace(
  scope: ApiKeyWorkspaceScope | undefined,
  workspaceId: string,
): boolean {
  if (!scope || scope.kind === "all") return true;
  return scope.kind === "workspace" && scope.workspaceId === workspaceId;
}

export function isWorkspaceScoped(
  scope: ApiKeyWorkspaceScope | undefined,
): scope is Exclude<ApiKeyWorkspaceScope, { kind: "all" }> {
  return !!scope && scope.kind !== "all";
}

export function requestWorkspaceScope(
  c: Context,
): ApiKeyWorkspaceScope | undefined {
  const apiKey = c.get("apiKey") as
    | { workspaceScope?: ApiKeyWorkspaceScope }
    | undefined;
  return apiKey?.workspaceScope;
}

// 404, not 403: a scoped key must not learn that another workspace exists.
export function assertKeyReachesWorkspace(
  c: Context,
  workspaceId: string,
  notFoundMessage = "Workspace not found",
): void {
  if (!scopeAllowsWorkspace(requestWorkspaceScope(c), workspaceId)) {
    throw new HTTPException(404, { message: notFoundMessage });
  }
}
