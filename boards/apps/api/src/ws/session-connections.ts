import type { WSContext } from "hono/ws";
import type { UserBroadcastMessage } from "./broadcast-adapter";

/**
 * Closing the sockets of some sessions of a user, not all (TB-31 R-5
 * «Сокеты»). A socket checks its session only on the handshake, so a revoked
 * session would get board events until the socket drops.
 *
 * - `replaced`: the same browser got a new session (confirmation by key).
 *   Close 4001 with no message: the tab reconnects by its usual path, and the
 *   handshake with the new cookie passes. No `get-session` round trip — the
 *   4001 frame overtakes the response with the new cookie.
 * - `revoked`: the session is gone for good. `USER_ACCESS_REVOKED`, then
 *   1008: the tab signs out, as with `revokeUserConnections`.
 */
export type SessionRevokeMode = "replaced" | "revoked";

export const SESSIONS_REVOKED = "SESSIONS_REVOKED";
export const SESSION_REPLACED_CODE = 4001;

export type SessionsRevoked = {
  sessionIds: ReadonlySet<string>;
  mode: SessionRevokeMode;
};

type SessionConnection = { ws: WSContext; sessionId?: string };

const USER_ACCESS_REVOKED = JSON.stringify({ type: "USER_ACCESS_REVOKED" });

export function sessionsRevokedMessage(
  sessionIds: readonly string[],
  mode: SessionRevokeMode,
): UserBroadcastMessage {
  return { type: SESSIONS_REVOKED, sessionIds: [...new Set(sessionIds)], mode };
}

/** A message of another shape closes nothing. */
export function readSessionsRevoked(
  message: UserBroadcastMessage,
): SessionsRevoked | null {
  if (message.type !== SESSIONS_REVOKED) return null;
  const { sessionIds, mode } = message;
  if (mode !== "replaced" && mode !== "revoked") return null;
  if (
    !Array.isArray(sessionIds) ||
    !sessionIds.every((id) => typeof id === "string" && id.length > 0)
  )
    return null;
  return { sessionIds: new Set(sessionIds as string[]), mode };
}

/**
 * Sessions revoked in the last few minutes, kept per instance so that a socket
 * opened between the handshake check and the revocation broadcast still gets
 * closed (TB-281, TB-274). The window is short: a connection registers in
 * `onOpen` milliseconds after its handshake.
 */
const REVOKED_TTL_MS = 5 * 60 * 1000;
const recentlyRevoked = new Map<
  string,
  { until: number; mode: SessionRevokeMode }
>();

export function rememberRevokedSessions(
  sessionIds: Iterable<string>,
  mode: SessionRevokeMode = "revoked",
): void {
  const until = Date.now() + REVOKED_TTL_MS;
  for (const id of sessionIds) recentlyRevoked.set(id, { until, mode });
  if (recentlyRevoked.size <= 1000) return;
  // Bounded: expired ids first, then the oldest.
  for (const [id, { until: expires }] of recentlyRevoked)
    if (expires <= Date.now()) recentlyRevoked.delete(id);
  for (const id of recentlyRevoked.keys())
    if (recentlyRevoked.size > 1000) recentlyRevoked.delete(id);
    else break;
}

/** The revocation of this session, if it happened within the window. */
export function revokedSession(
  sessionId: string | undefined,
): SessionRevokeMode | null {
  if (!sessionId) return null;
  const found = recentlyRevoked.get(sessionId);
  if (found === undefined) return null;
  if (found.until <= Date.now()) {
    recentlyRevoked.delete(sessionId);
    return null;
  }
  return found.mode;
}

/** Test hook: the window starts empty. */
export function forgetRevokedSessions(): void {
  recentlyRevoked.clear();
}

/**
 * Removes the connections of the listed sessions from `connections` and
 * closes them. A connection without a session (an API key) stays.
 * `notify`: a user socket gets `USER_ACCESS_REVOKED` before 1008.
 */
export function closeSessionConnections<C extends SessionConnection>(
  connections: Set<C>,
  { sessionIds, mode }: SessionsRevoked,
  notify: boolean,
  belongs: (conn: C) => boolean = () => true,
): void {
  for (const conn of [...connections]) {
    if (!conn.sessionId || !sessionIds.has(conn.sessionId)) continue;
    if (!belongs(conn)) continue;
    connections.delete(conn);
    if (mode === "revoked" && notify) {
      try {
        conn.ws.send(USER_ACCESS_REVOKED);
      } catch {
        /* A dead socket still gets the close below. */
      }
    }
    try {
      if (mode === "replaced")
        conn.ws.close(SESSION_REPLACED_CODE, "Session replaced");
      else conn.ws.close(1008, "User access revoked");
    } catch {
      /* Already closed. */
    }
  }
}
