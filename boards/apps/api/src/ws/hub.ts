// The broadcast adapter of this instance: created once, shared by delivery and
// publishing, torn down at shutdown. Project broadcasts are batched here.
import { randomUUID } from "node:crypto";
import type {
  BroadcastAdapter,
  BroadcastMessage,
  ProjectBroadcastMessage,
  UserBroadcast,
} from "./broadcast-adapter";
import { InMemoryBroadcastAdapter } from "./in-memory-broadcast-adapter";
import { RedisBroadcastAdapter } from "./redis-broadcast-adapter";
import { isRedisConfigured } from "../redis";
import { hasWorkspaceAccess, syncWorkspaceAccess } from "./workspace-access";
import { createRevocationDelivery } from "./revocation-delivery";
import {
  deliverToLocalConnections,
  deliverToLocalUserConnections,
} from "./delivery";
import { recheckLocalProjectAccess } from "./delivery";
import { projectConnections, userConnections } from "./connections";

export let adapter: BroadcastAdapter | null = null;
export const INSTANCE_ID = randomUUID();
export let revocationDelivery:
  | ReturnType<typeof createRevocationDelivery>
  | undefined;
export let receivedRevocations:
  | ReturnType<typeof createRevocationDelivery>
  | undefined;

/**
 * Batching queues and timers local per-instance.
 * They accumulate messages before flushing to the broadcast adapter.
 */
const projectBroadcastQueues = new Map<
  string,
  Map<string, { message: ProjectBroadcastMessage; excludeInitiatorId?: string }>
>();
const projectBroadcastTimeouts = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

// --- Subscribe to incoming broadcasts and deliver to local connections ---
export async function initializeWebSocketAdapter() {
  if (adapter) return;

  const nextAdapter = isRedisConfigured()
    ? new RedisBroadcastAdapter()
    : new InMemoryBroadcastAdapter();

  const retryReceived = createRevocationDelivery({
    async publishToUser(msg) {
      if (
        await hasWorkspaceAccess(msg.userId, msg.message.workspaceId as string)
      )
        return;
      if (receivedRevocations !== retryReceived) return;
      deliverToLocalUserConnections(msg.userId, msg.message);
    },
  });
  receivedRevocations = retryReceived;
  try {
    await nextAdapter.subscribe((msg: BroadcastMessage) => {
      return deliverToLocalConnections(
        msg.projectId,
        msg.message,
        msg.excludeInitiatorId,
        msg.authorizationBatch,
      );
    });
    await nextAdapter.subscribeToUser(
      async (msg: UserBroadcast) => {
        if (msg.origin === INSTANCE_ID) {
          return;
        }
        if (
          msg.message.type === "WORKSPACE_ACCESS_REVOKED" &&
          typeof msg.message.workspaceId === "string" &&
          !msg.message.force
        ) {
          try {
            // Redis can deliver an offline-queued initial publish after this
            // member has been re-added. Check the recipient's current access.
            if (await hasWorkspaceAccess(msg.userId, msg.message.workspaceId))
              return;
          } catch (error) {
            console.error(
              "Failed to verify received workspace revocation:",
              error,
            );
            await retryReceived.send(msg);
            return;
          }
        }
        deliverToLocalUserConnections(msg.userId, msg.message);
      },
      async () => {
        await Promise.all([
          ...[...userConnections].flatMap(([userId, connections]) =>
            [...connections].map(({ ws }) => syncWorkspaceAccess(userId, ws)),
          ),
          recheckLocalProjectAccess(),
        ]);
      },
    );
  } catch (err) {
    retryReceived.stop();
    receivedRevocations = undefined;
    await nextAdapter.shutdown().catch(() => {});
    throw err;
  }

  adapter = nextAdapter;
  revocationDelivery = createRevocationDelivery(nextAdapter);
  console.log(`📡 WebSockets Initialized using: "${adapter.constructor.name}"`);
}

export async function shutdownWebSocketAdapter() {
  revocationDelivery?.stop();
  revocationDelivery = undefined;
  receivedRevocations?.stop();
  receivedRevocations = undefined;
  const pendingQueues = [...projectBroadcastQueues.entries()];

  for (const timeout of projectBroadcastTimeouts.values()) {
    clearTimeout(timeout);
  }
  projectBroadcastTimeouts.clear();
  projectBroadcastQueues.clear();

  const currentAdapter = adapter;
  if (currentAdapter) {
    await Promise.allSettled(
      pendingQueues.flatMap(([projectId, queue]) =>
        [...queue.values()].map(({ message, excludeInitiatorId }) =>
          currentAdapter.publish({ projectId, message, excludeInitiatorId }),
        ),
      ),
    );
  }

  await currentAdapter?.shutdown();
  adapter = null;
}

export function closeLocalProjectConnections(projectId: string) {
  const timeout = projectBroadcastTimeouts.get(projectId);
  if (timeout) clearTimeout(timeout);
  projectBroadcastTimeouts.delete(projectId);
  projectBroadcastQueues.delete(projectId);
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

export function broadcastToProject(
  projectId: string,
  message: ProjectBroadcastMessage,
  excludeInitiatorId?: string,
) {
  if (!adapter) {
    console.warn("broadcastToProject called before adapter initialization");
    return;
  }

  if (!projectBroadcastQueues.has(projectId)) {
    projectBroadcastQueues.set(projectId, new Map());
  }

  const messageKey = `${message.type === "TASKS_REORDERED" ? `${message.type}:${crypto.randomUUID()}` : message.type}:${message.taskId ?? ""}:${message.sourceTaskId ?? ""}:${message.targetTaskId ?? ""}`;
  const previous = projectBroadcastQueues.get(projectId)?.get(messageKey);
  projectBroadcastQueues.get(projectId)?.set(messageKey, {
    message: {
      ...message,
      ...(previous?.message.linksChanged ? { linksChanged: true } : {}),
      ...(previous?.message.completionChanged
        ? { completionChanged: true }
        : {}),
      ...(previous?.message.taskTitleChanged ? { taskTitleChanged: true } : {}),
    },
    excludeInitiatorId,
  });

  if (projectBroadcastTimeouts.has(projectId)) {
    return;
  }

  const timeout = setTimeout(() => {
    projectBroadcastTimeouts.delete(projectId);
    const queue = projectBroadcastQueues.get(projectId);
    projectBroadcastQueues.delete(projectId);

    if (!queue || !adapter) return;

    // Only this captured flush may share its authorization snapshot.
    const authorizationBatch = randomUUID();
    // Publish each queued message through the adapter
    for (const { message: msg, excludeInitiatorId: exId } of queue.values()) {
      void adapter
        .publish({
          projectId,
          message: msg,
          excludeInitiatorId: exId,
          authorizationBatch,
        })
        .catch((err) => {
          console.error(
            `Failed to publish broadcast for project ${projectId}:`,
            err,
          );
        });
    }
  }, 100);

  projectBroadcastTimeouts.set(projectId, timeout);
}
