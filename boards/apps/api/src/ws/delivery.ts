// Delivery of broadcasts and revocations to this instance's sockets, and the
// publishing that reaches the other instances. The registries live in
// ./connections, the adapter in ./hub.
import db from "../database";
import { projectTable, userTable, workspaceUserTable } from "../database/schema";
import { and, eq, inArray } from "drizzle-orm";
import { findInaccessibleProjectIds } from "../project-access/find-inaccessible-project-ids";
import { filterUsersWithProjectAccess } from "../project-access/filter-users-with-project-access";
import { hasInstanceAdminRole, instanceAdminRoleSql } from "../utils/instance-admin-role";
import type { ProjectBroadcastMessage, UserBroadcastMessage } from "./broadcast-adapter";
import type { ProjectConnection } from "./connections";
import {
  projectConnections,
  removeConnection,
  userConnections,
} from "./connections";
import { createRevocationDelivery } from "./revocation-delivery";
import {
  closeSessionConnections,
  readSessionsRevoked,
  type SessionRevokeMode,
  sessionsRevokedMessage,
} from "./session-connections";
import { hasWorkspaceAccess, syncWorkspaceAccess } from "./workspace-access";

export const INSTANCE_ID = crypto.randomUUID();
export let revocationDelivery:
  | ReturnType<typeof createRevocationDelivery>
  | undefined;
export let receivedRevocations:
  | ReturnType<typeof createRevocationDelivery>
  | undefined;

export function setRevocationDelivery(
  delivery: ReturnType<typeof createRevocationDelivery> | undefined,
) {
  revocationDelivery = delivery;
}

export function setReceivedRevocations(
  delivery: ReturnType<typeof createRevocationDelivery> | undefined,
) {
  receivedRevocations = delivery;
}

export function broadcastToUser(userId: string, message: UserBroadcastMessage) {
  deliverToLocalUserConnections(userId, message);

  if (!adapterForPublish()) {
    return;
  }

  void adapterForPublish()
    ?.publishToUser({ userId, message, origin: INSTANCE_ID })
    .catch((err) => {
      console.error("Failed to publish a user broadcast:", err);
    });
}

// The adapter is owned by ./hub; delivery only reads it.
let adapterForPublish: () => import("./broadcast-adapter").BroadcastAdapter | null =
  () => null;

export function useAdapter(
  read: () => import("./broadcast-adapter").BroadcastAdapter | null,
) {
  adapterForPublish = read;
}

export function deliverToLocalUserConnections(
  userId: string,
  message: UserBroadcastMessage,
) {
  const sessions = readSessionsRevoked(message);
  if (sessions) {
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

export function closeLocalProjectConnections(projectId: string) {
  const connections = projectConnections.get(projectId);
  projectConnections.delete(projectId);
  for (const conn of connections ?? []) {
    try {
      conn.ws.send(JSON.stringify({ type: "PROJECT_MOVED", projectId }));
    } catch {
      /* The socket may already be closed. */
    }
    try {
      conn.ws.close(1008, "Project workspace changed");
    } catch {
      /* Already closed. */
    }
  }
}

export async function closeProjectConnections(projectId: string) {
  closeLocalProjectConnections(projectId);
  try {
    await adapterForPublish()?.publish({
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

const workspaceLookups = new Map<string, Promise<string | null>>();
function currentProjectWorkspace(projectId: string) {
  let pending = workspaceLookups.get(projectId);
  if (!pending) {
    pending = db
      .select({ workspaceId: projectTable.workspaceId })
      .from(projectTable)
      .where(eq(projectTable.id, projectId))
      .limit(1)
      .then(([project]) => project?.workspaceId ?? null)
      .finally(() => workspaceLookups.delete(projectId));
    workspaceLookups.set(projectId, pending);
  }
  return pending;
}

const authorizationLookups = new Map<
  string,
  Promise<{
    workspaceId: string | null;
    members: Set<string>;
    restricted: Set<string>;
  } | null>
>();
function currentBroadcastAccess(
  projectId: string,
  recipients: Array<{ userId: string }>,
  authorizationBatch: string,
) {
  const userIds = [...new Set(recipients.map((conn) => conn.userId))].sort();
  const key = JSON.stringify([projectId, authorizationBatch, userIds]);
  let pending = authorizationLookups.get(key);
  if (!pending) {
    pending = (async () => {
      let workspaceId: string | null;
      try {
        workspaceId = await currentProjectWorkspace(projectId);
      } catch (error) {
        console.error("Failed to validate project broadcast access:", error);
        return null;
      }
      let members = new Set<string>();
      let restricted = new Set<string>();
      if (workspaceId) {
        try {
          const [rows, permitted] = await Promise.all([
            db
              .select({ userId: workspaceUserTable.userId })
              .from(workspaceUserTable)
              .where(
                and(
                  eq(workspaceUserTable.workspaceId, workspaceId),
                  inArray(workspaceUserTable.userId, userIds),
                ),
              ),
            filterUsersWithProjectAccess(userIds, projectId),
          ]);
          members = new Set(rows.map((row) => row.userId));
          restricted = new Set(
            userIds.filter((userId) => !permitted.has(userId)),
          );
          const nonmembers = userIds.filter((userId) => !members.has(userId));
          if (nonmembers.length > 0) {
            const admins = await db
              .select({ userId: userTable.id, role: userTable.role })
              .from(userTable)
              .where(
                and(
                  inArray(userTable.id, nonmembers),
                  instanceAdminRoleSql(userTable.role),
                ),
              );
            for (const admin of admins) members.add(admin.userId);
          }
        } catch (error) {
          console.error("Failed to validate broadcast membership:", error);
          return null;
        }
      }
      return { workspaceId, members, restricted };
    })().finally(() => authorizationLookups.delete(key));
    authorizationLookups.set(key, pending);
  }
  return pending;
}

export async function deliverToLocalConnections(
  projectId: string,
  message: ProjectBroadcastMessage,
  excludeInitiatorId?: string,
  authorizationBatch: string = crypto.randomUUID(),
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
  const { workspaceId, members, restricted } = access;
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

export type { ProjectConnection };
