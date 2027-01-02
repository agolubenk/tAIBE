import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { BaseVariables } from "../openapi";
import { isTokenCaller } from "../utils/token-caller-text";
import { hasInstanceAdminRole } from "../utils/instance-admin-role";

// owner-queue is internal: the owner's answer read from the owner queue
// (TB-102 R-3). No HTTP route and no token resolves to it.
export type ForestActorKind =
  | "owner-ui"
  | "member-ui"
  | "agent"
  | "owner-queue"
  // The server's own writes: sync refusals and the scheduler (TB-45, Д1).
  // No HTTP route and no token resolves to it either.
  | "system";

// TB-295: where the session came from, sent by the MCP server on every call
// in headers. Only hashes and ids: the journal never stores prompt texts.
export type SessionContext = {
  genomeHash: string | null;
  promptHash: string | null;
  wake: "human" | "peer" | "timer" | null;
  parentId: string | null;
};

export type ForestActor = {
  kind: ForestActorKind;
  // Stable per session: the lease holder and the journal actor.
  id: string;
  name: string;
  userId: string;
  context?: SessionContext;
};

export const SESSION_LABEL_HEADER = "x-t-boards-session";
const SESSION_LABEL_PATTERN = /^[\p{L}\p{N} ._:/#-]{1,80}$/u;

export const GENOME_HASH_HEADER = "x-t-boards-genome";
export const PROMPT_HASH_HEADER = "x-t-boards-prompt";
export const WAKE_HEADER = "x-t-boards-wake";
export const PARENT_HEADER = "x-t-boards-parent";
const HASH12_PATTERN = /^[0-9a-f]{12}$/;
const LINEAGE_PATTERN = /^r(?:\.[a-z0-9]{1,20})*$/;
const WAKES = new Set(["human", "peer", "timer"]);

function hash12(raw: string | undefined): string | null {
  const value = raw?.trim();
  return value && HASH12_PATTERN.test(value) ? value : null;
}

function wake(raw: string | undefined): SessionContext["wake"] {
  const value = raw?.trim();
  return value && WAKES.has(value) ? (value as SessionContext["wake"]) : null;
}

function parentLine(raw: string | undefined): string | null {
  const value = raw?.trim();
  return value && LINEAGE_PATTERN.test(value) ? value : null;
}

// «-» from the launch line means none: no genome, or a first-generation
// session without a parent.
export function parseSessionContext(
  header: (name: string) => string | undefined,
): SessionContext | undefined {
  const context: SessionContext = {
    genomeHash: hash12(header(GENOME_HASH_HEADER)),
    promptHash: hash12(header(PROMPT_HASH_HEADER)),
    wake: wake(header(WAKE_HEADER)),
    parentId: parentLine(header(PARENT_HEADER)),
  };
  return Object.values(context).some(Boolean) ? context : undefined;
}

// A label the client gives its session. It names the session inside the
// credential's actor; it never changes whose credential it is.
export function parseSessionLabel(header: string | undefined): string | null {
  const raw = header?.trim();
  if (!raw) return null;
  let value = raw;
  if (!SESSION_LABEL_PATTERN.test(raw) && raw.includes("%")) {
    try {
      value = decodeURIComponent(raw);
    } catch {
      return null;
    }
  }
  return SESSION_LABEL_PATTERN.test(value) ? value : null;
}

function sessionLabel(c: Context): string | null {
  return parseSessionLabel(c.req.header(SESSION_LABEL_HEADER));
}

// The owner's «да» counts only from the owner's own browser session (N-011):
// a cookie session of an instance admin with no bearer token or API key.
// Anything holding a token — API keys, MCP, bearer sessions — is an agent.
export function resolveForestActor<E extends { Variables: BaseVariables }>(
  c: Context<E, any, any>,
): ForestActor {
  const userId = c.get("userId");
  if (!userId) throw new HTTPException(401, { message: "Unauthorized" });

  const apiKey = c.get("apiKey");
  const label = sessionLabel(c);

  const context = parseSessionContext((name) => c.req.header(name));
  const withContext = <T extends ForestActor>(actor: T): T =>
    context ? { ...actor, context } : actor;

  // R-010: an agent user is one session already; its id outlives key rotation.
  const user = c.get("user");
  const agentName =
    apiKey?.agent?.name ??
    ((user as { role?: string | null } | null)?.role === "agent"
      ? user?.name
      : undefined);
  if (agentName) {
    return withContext({
      kind: "agent",
      id: `agent:${userId}`,
      name: agentName,
      userId,
    });
  }

  // TB-144: one test of "holds a token" for the actor and the text mask.
  if (isTokenCaller(c)) {
    const base = apiKey ? `key:${apiKey.id}` : `bearer:${userId}`;
    return withContext({
      kind: "agent",
      id: label ? `${base}:${label}` : base,
      name: label ?? base,
      userId,
    });
  }

  const session = c.get("session");
  if (!user || !session) {
    throw new HTTPException(401, { message: "Unauthorized" });
  }
  const isOwner = hasInstanceAdminRole((user as { role?: string | null }).role);
  return withContext({
    kind: isOwner ? "owner-ui" : "member-ui",
    id: `session:${session.id}`,
    name: user.name || user.email,
    userId,
  });
}
