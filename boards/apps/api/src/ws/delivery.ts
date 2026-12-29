// Delivery of broadcasts and revocations to this instance's sockets, and the
// publishing that reaches the other instances. Registries: ./connections.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { WSContext } from "hono/ws";
import db from "../database";
import {
  sessionTable,
  userTable,
  workspaceUserTable,
} from "../database/schema";
import { findInaccessibleProjectIds } from "../project-access/find-inaccessible-project-ids";
import { hasInstanceAdminRole } from "../utils/instance-admin-role";
import type {
  ProjectBroadcastMessage,
  UserBroadcastMessage,
} from "./broadcast-adapter";
import { currentBroadcastAccess } from "./access";
import {
  adapter,
  closeLocalProjectConnections,
  INSTANCE_ID,
  revocationDelivery,
} from "./hub";
import {
  projectConnections,
  removeConnection,
  userConnections,
} from "./connections";
import {
  closeSessionConnections,
  readSessionsRevoked,
  rememberRevokedSessions,
  revokedSession,
  SESSION_REPLACED_CODE,
  type SessionRevokeMode,
  sessionsRevokedMessage,
} from "./session-connections";

export function broadcastToUser(userId: string, message: UserBroadcastMessage) {
  deliverToLocalUserConnections(userId, message);

  if (!adapter) {
    return;
  }

  void adapter
    .publishToUser({ userId, message, origin: INSTANCE_ID })
    .catch((err) => {
      console.error("Failed to publish a user broadcast:", err);
    });
}

export function deliverToLocalUserConnections(
  userId: string,
  message: UserBroadcastMessage,
) {
  const sessions = readSessionsRevoked(message);
  if (sessions) {
    // A socket opened after the broadcast would never hear it; onOpen reads
    // this window instead (TB-281, TB-274).
    rememberRevokedSessions(sessions.sessionIds, sessions.mode);
    for (const [projectId, connections] of projectConnections) {
      closeSessionConnections(connections, sessions, false, (conn) => {
        return conn.userId === userId;
      });
      if (connections.size === 0) projectConnections.delete(projectId);
    }
    const own = userConnections.get(userId);
    if (own) closeSessionConnections(own, sessions, true);
    if (own?.size === 0) userConnections.delete(userId);
    return;
  }
  if (
    message.type === "WORKSPACE_ACCESS_REVOKED" &&
    typeof message.workspaceId === "string"
  ) {
    revokeLocalWorkspaceConnections(userId, message.workspaceId);
  }
  if (
    message.type === "PROJECT_ACCESS_CHANGED" &&
    typeof message.workspaceId === "string"
  ) {
    void revokeLocalProjectConnections(userId, message.workspaceId);
  }
  const allAccessRevoked = message.type === "USER_ACCESS_REVOKED";
  if (allAccessRevoked) {
    for (const [projectId, connections] of projectConnections)
      for (const conn of [...connections]) {
        if (conn.userId !== userId) continue;
        removeConnection(projectId, conn);
        try {
          conn.ws.close(1008, "User access revoked");
        } catch {
          /* Already closed. */
        }
      }
  }
  const connections = userConnections.get(userId);
  if (!connections) return;

  const payload = JSON.stringify(message);
  for (const conn of connections) {
    try {
      conn.ws.send(payload);
    } catch {
      connections.delete(conn);
    }
    if (allAccessRevoked) {
      connections.delete(conn);
      try {
        conn.ws.close(1008, "User access revoked");
      } catch {
        /* Already closed. */
      }
    }
  }
  if (connections.size === 0) {
    userConnections.delete(userId);
  }
}

export async function closeProjectConnections(projectId: string) {
  closeLocalProjectConnections(projectId);
  try {
    await adapter?.publish({
      projectId,
      message: { type: "PROJECT_MOVED", projectId },
    });
  } catch (error) {
    // Delivery also checks the workspace, so missed Redis notifications cannot
    // leave old connections receiving future project updates.
    console.error("Failed to publish project move:", error);
  }
}

export function revokeLocalWorkspaceConnections(
  userId: string,
  workspaceId: string,
) {
  for (const [projectId, connections] of projectConnections) {
    for (const conn of [...connections]) {
      if (conn.userId !== userId || conn.workspaceId !== workspaceId) continue;
      removeConnection(projectId, conn);
      try {
        conn.ws.close(1008, "Workspace access revoked");
      } catch {
        /* Already closed. */
      }
    }
  }
}

export async function revokeLocalProjectConnections(
  userId: string,
  workspaceId?: string,
) {
  const revokedWorkspaceIds = new Set<string>();
  const owned = [...projectConnections].flatMap(([projectId, connections]) =>
    [...connections]
      .filter(
        (conn) =>
          conn.userId === userId &&
          (workspaceId === undefined || conn.workspaceId === workspaceId),
      )
      .map((conn) => ({ projectId, conn })),
  );
  if (owned.length === 0) return revokedWorkspaceIds;
  let denied: Set<string>;
  try {
    denied = new Set(
      await findInaccessibleProjectIds(
        userId,
        owned.map(({ projectId }) => projectId),
      ),
    );
  } catch (error) {
    console.error("Failed to verify project access:", error);
    return revokedWorkspaceIds;
  }
  for (const { projectId, conn } of owned) {
    if (!denied.has(projectId)) continue;
    if (!projectConnections.get(projectId)?.has(conn)) continue;
    removeConnection(projectId, conn);
    revokedWorkspaceIds.add(conn.workspaceId);
    try {
      conn.ws.close(1008, "Project access revoked");
    } catch {}
  }
  return revokedWorkspaceIds;
}

export async function recheckLocalProjectAccess() {
  const userIds = new Set(
    [...projectConnections.values()].flatMap((connections) =>
      [...connections].map((conn) => conn.userId),
    ),
  );
  await Promise.all(
    [...userIds].map(async (userId) => {
      for (const workspaceId of await revokeLocalProjectConnections(userId)) {
        const payload = JSON.stringify({
          type: "PROJECT_ACCESS_CHANGED",
          workspaceId,
        });
        for (const { ws } of userConnections.get(userId) ?? []) {
          try {
            ws.send(payload);
          } catch {}
        }
      }
    }),
  );
}

export async function revokeUserConnections(userId: string) {
  const message = { type: "USER_ACCESS_REVOKED" };
  deliverToLocalUserConnections(userId, message);
  await revocationDelivery?.send({ userId, message, origin: INSTANCE_ID });
}

/** Closes only the sockets of these sessions, on every instance (TB-31 R-5). */
export async function revokeSessionConnections(
  userId: string,
  sessionIds: readonly string[],
  mode: SessionRevokeMode,
) {
  if (sessionIds.length === 0) return;
  const message = sessionsRevokedMessage(sessionIds, mode);
  deliverToLocalUserConnections(userId, message);
  await revocationDelivery?.send({ userId, message, origin: INSTANCE_ID });
}

export async function revokeWorkspaceConnections(
  userId: string,
  workspaceId: string,
  options: { force?: boolean; role?: string | null } = {},
) {
  if (!options.force) {
    try {
      const [user] =
        "role" in options
          ? [{ role: options.role }]
          : await db
              .select({ userId: userTable.id, role: userTable.role })
              .from(userTable)
              .where(eq(userTable.id, userId));
      if (hasInstanceAdminRole(user?.role)) return;
    } catch (error) {
      console.error("Failed to read role after membership removal:", error);
    }
  }
  deliverToLocalUserConnections(userId, {
    type: "WORKSPACE_ACCESS_REVOKED",
    workspaceId,
  });
  await revocationDelivery?.send(
    {
      userId,
      message: {
        type: "WORKSPACE_ACCESS_REVOKED",
        workspaceId,
        ...(options.force ? { force: true } : {}),
      },
      origin: INSTANCE_ID,
    },
    options.force
      ? undefined
      : async () => {
          const [[user], members] = await Promise.all([
            db
              .select({ role: userTable.role })
              .from(userTable)
              .where(eq(userTable.id, userId)),
            db
              .select({ userId: workspaceUserTable.userId })
              .from(workspaceUserTable)
              .where(
                and(
                  eq(workspaceUserTable.userId, userId),
                  eq(workspaceUserTable.workspaceId, workspaceId),
                ),
              ),
          ]);
          return !hasInstanceAdminRole(user?.role) && members.length === 0;
        },
  );
}

export async function deliverToLocalConnections(
  projectId: string,
  message: ProjectBroadcastMessage,
  excludeInitiatorId?: string,
  authorizationBatch: string = randomUUID(),
) {
  if (message.type === "PROJECT_MOVED") {
    closeLocalProjectConnections(projectId);
    return;
  }
  const connections = projectConnections.get(projectId);
  if (!connections) return;
  const recipients = [...connections];
  const access = await currentBroadcastAccess(
    projectId,
    recipients,
    authorizationBatch,
  );
  if (!access) return;
  const { workspaceId, members, restricted, readers, apiKeys } = access;
  const payload = JSON.stringify(message);
  for (const conn of recipients) {
    // A move may have closed these connections while the lookup was in flight.
    if (!projectConnections.get(projectId)?.has(conn)) continue;
    const revoked =
      conn.workspaceId !== workspaceId
        ? "Project workspace changed"
        : !members.has(conn.userId)
          ? "Workspace access revoked"
          : restricted.has(conn.userId)
            ? "Project access revoked"
            : !readers.has(conn.userId) ||
                (conn.apiKeyId && apiKeys.get(conn.apiKeyId) !== conn.userId)
              ? "Read permission revoked"
              : null;
    if (revoked) {
      removeConnection(projectId, conn);
      try {
        conn.ws.close(1008, revoked);
      } catch {
        /* Already closed. */
      }
      continue;
    }
    if (excludeInitiatorId && conn.initiatorId === excludeInitiatorId) continue;
    try {
      conn.ws.send(payload);
    } catch {
      removeConnection(projectId, conn);
    }
  }
}

/**
 * A socket whose session died between the handshake and onOpen never hears the
 * revocation broadcast (TB-281, TB-274). Registering first and asking after
 * closes it: the tombstone of a partial revocation, or the session row itself
 * being gone for a full one. One read per opening, none per message.
 */
export async function closeIfSessionRevoked(
  ws: WSContext,
  userId: string,
  sessionId: string | undefined,
  notify: boolean,
): Promise<boolean> {
  if (!sessionId) return false;
  let mode = revokedSession(sessionId);
  if (mode === null) {
    try {
      const [row] = await db
        .select({ id: sessionTable.id })
        .from(sessionTable)
        .where(eq(sessionTable.id, sessionId))
        .limit(1);
      if (row) return false;
      // No row and no tombstone: the revocation of another instance may not
      // have arrived yet. A user with another session lost one of several
      // («replaced»); with none left, all access was revoked. Guessing the
      // sign-out is the worse error, so an unknown stays a reconnect.
      const [other] = await db
        .select({ id: sessionTable.id })
        .from(sessionTable)
        .where(eq(sessionTable.userId, userId))
        .limit(1);
      mode = other ? "replaced" : "revoked";
    } catch {
      // Unreadable is not revoked: close so the client retries the opening.
      try {
        ws.close(1011, "Session check failed");
      } catch {
        /* Already closed. */
      }
      return true;
    }
  }
  if (mode !== "replaced" && notify) {
    try {
      ws.send(JSON.stringify({ type: "USER_ACCESS_REVOKED" }));
    } catch {
      /* A dead socket still gets the close. */
    }
  }
  try {
    if (mode === "replaced")
      ws.close(SESSION_REPLACED_CODE, "Session replaced");
    else ws.close(1008, "User access revoked");
  } catch {
    /* Already closed. */
  }
  return true;
}
