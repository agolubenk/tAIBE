import type { Context } from "hono";
import { ApiError } from "../errors/api-error";
import {
  type ApiKeyMetadataState,
  readApiKeyMetadata,
} from "./api-key-workspace-scope";

// t-boards: TB-96. A key created with metadata { access: "read" } only reads:
// GET and HEAD, every other method gets 403. Keys without the field keep the
// access they had. Any other value, or metadata that cannot be read, also reads
// only: a leaked key must not get more than its owner chose.
//
// TB-45 rule 7, A2 (owner, 15.11): { access: "guard-runs", guardRepos: [...] }
// only records guard runs of CI, on one route (guard-runs-key.ts), for the
// repos listed when the key was made. A stolen key of one product cannot
// colour the ci cards of another.
export type GuardRunsAccess = { kind: "guard-runs"; repos: string[] };
export type ApiKeyAccess = "full" | "read" | GuardRunsAccess;

// The A2 list: "owner/name", compared without case. Anything else is dropped,
// so a list that cannot be read allows no repo.
const REPO = /^[\w.-]+\/[\w.-]+$/;
export const GUARD_REPOS_MAX = 20;

function parseGuardRepos(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const repos = raw
    .filter((repo): repo is string => typeof repo === "string")
    .filter((repo) => REPO.test(repo))
    .map((repo) => repo.toLowerCase());
  return [...new Set(repos)].slice(0, GUARD_REPOS_MAX);
}

export function isGuardRunsAccess(
  access: ApiKeyAccess | undefined,
): access is GuardRunsAccess {
  return typeof access === "object" && access.kind === "guard-runs";
}

const READ_METHODS = new Set(["GET", "HEAD"]);

export function accessFromMetadata(state: ApiKeyMetadataState): ApiKeyAccess {
  if (state.kind === "missing") return "full";
  if (state.kind === "unreadable") return "read";
  const { value } = state;
  if (value === null) return "full";
  if (typeof value !== "object" || Array.isArray(value)) return "read";
  if (!("access" in value)) return "full";
  const { access, guardRepos } = value as {
    access: unknown;
    guardRepos?: unknown;
  };
  if (access === "guard-runs") {
    return { kind: "guard-runs", repos: parseGuardRepos(guardRepos) };
  }
  return access === "full" ? "full" : "read";
}

export function parseApiKeyAccess(metadata: unknown): ApiKeyAccess {
  return accessFromMetadata(readApiKeyMetadata(metadata));
}

// A guard-runs key passes no method here: its one route is let through by
// the guard before this check (scoped-api-key-guard.ts), and every other
// route, the auth routes too, refuses it.
export function keyAccessAllowsMethod(
  access: ApiKeyAccess | undefined,
  method: string,
): boolean {
  if (isGuardRunsAccess(access)) return false;
  return access !== "read" || READ_METHODS.has(method.toUpperCase());
}

export function requestKeyAccess(c: Context): ApiKeyAccess | undefined {
  const apiKey = c.get("apiKey") as { access?: ApiKeyAccess } | undefined;
  return apiKey?.access;
}

export function assertKeyAccessAllowsMethod(
  access: ApiKeyAccess | undefined,
  method: string,
): void {
  if (keyAccessAllowsMethod(access, method)) return;
  if (isGuardRunsAccess(access)) throw guardRunsOnly();
  throw new ApiError(403, {
    message: "This API key is read-only",
    code: "API_KEY_READ_ONLY",
  });
}

export const GUARD_RUNS_ROUTE = /^\/api\/forest\/([^/]+)\/guard-runs\/?$/;

export function guardRunsOnly() {
  return new ApiError(403, {
    message:
      "This API key only records guard runs: POST /api/forest/{workspaceId}/guard-runs",
    code: "API_KEY_GUARD_RUNS_ONLY",
  });
}

// The one route of a guard-runs key; the answer is the workspace id in it.
export function assertGuardRunsRoute(method: string, path: string): string {
  const workspaceId =
    method.toUpperCase() === "POST" ? GUARD_RUNS_ROUTE.exec(path)?.[1] : null;
  if (!workspaceId) throw guardRunsOnly();
  // Raw, not decoded: ids are plain, and an encoded one does not match the
  // key's workspace (403) instead of throwing on a broken escape.
  return workspaceId;
}
