// The registries of live sockets on this instance: user-scoped and
// project-scoped. Delivery, revocation and access checks read them; the
// handlers that open sockets write them.
import type { WSContext } from "hono/ws";

export type ProjectConnection = {
  ws: WSContext;
  userId: string;
  initiatorId: string;
  workspaceId: string;
  sessionId?: string;
};

export type UserConnection = {
  ws: WSContext;
  sessionId?: string;
};

/**
 * User-scoped connections: tracks WebSocket connections keyed by userId.
 * Used for delivering user-targeted events like NOTIFICATION_CREATED.
 */
export const userConnections = new Map<string, Set<UserConnection>>();

/**
 * Local connections: each instance tracks only its own WebSocket connections.
 */
export const projectConnections = new Map<string, Set<ProjectConnection>>();

export function addUserConnection(
  userId: string,
  ws: WSContext,
  sessionId?: string,
) {
  if (!userConnections.has(userId)) {
    userConnections.set(userId, new Set());
  }
  const conn: UserConnection = { ws, sessionId };
  userConnections.get(userId)?.add(conn);
  return conn;
}

export function removeUserConnection(userId: string, conn: UserConnection) {
  const connections = userConnections.get(userId);
  if (connections) {
    connections.delete(conn);
    if (connections.size === 0) {
      userConnections.delete(userId);
    }
  }
}

export function addConnection(
  projectId: string,
  ws: WSContext,
  userId: string,
  initiatorId: string,
  workspaceId: string,
  sessionId?: string,
) {
  if (!projectConnections.has(projectId)) {
    projectConnections.set(projectId, new Set());
  }
  const conn: ProjectConnection = {
    ws,
    userId,
    initiatorId,
    workspaceId,
    sessionId,
  };
  projectConnections.get(projectId)?.add(conn);
  return conn;
}

export function removeConnection(projectId: string, conn: ProjectConnection) {
  const connections = projectConnections.get(projectId);
  if (connections) {
    connections.delete(conn);
    if (connections.size === 0) {
      projectConnections.delete(projectId);
    }
  }
}
