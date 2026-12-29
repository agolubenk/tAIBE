// Read access of broadcast recipients: the project's workspace, its members
// and who is restricted from the project. Lookups are shared per batch.
import { and, eq, inArray } from "drizzle-orm";
import db from "../database";
import {
  projectTable,
  userTable,
  workspaceUserTable,
} from "../database/schema";
import { filterUsersWithProjectAccess } from "../project-access/filter-users-with-project-access";
import { instanceAdminRoleSql } from "../utils/instance-admin-role";
import { getProjectReadAccess } from "./project-read-access";

const workspaceLookups = new Map<string, Promise<string | null>>();
export function currentProjectWorkspace(projectId: string) {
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

type BroadcastAccess = {
  workspaceId: string | null;
  members: Set<string>;
  restricted: Set<string>;
  readers: Set<string>;
  apiKeys: Map<string, string>;
};
// Delivery shares one authorization snapshot across a batch; keeping the
// resolved lookup for that batch avoids repeating role and API-key reads for
// every message in it. A new flush gets a new batch and fresh authorization.
const accessCacheTtlMs = 5_000;
const authorizationLookups = new Map<
  string,
  { expiresAt: number; pending: Promise<BroadcastAccess | null> }
>();
export function currentBroadcastAccess(
  projectId: string,
  recipients: Array<{ userId: string; apiKeyId?: string }>,
  authorizationBatch: string,
) {
  const userIds = [...new Set(recipients.map((conn) => conn.userId))].sort();
  const apiKeyIds = [
    ...new Set(
      recipients.flatMap((conn) => (conn.apiKeyId ? [conn.apiKeyId] : [])),
    ),
  ].sort();
  const key = JSON.stringify([
    projectId,
    authorizationBatch,
    userIds,
    apiKeyIds,
  ]);
  const now = Date.now();
  for (const [cachedKey, entry] of authorizationLookups) {
    if (entry.expiresAt <= now) authorizationLookups.delete(cachedKey);
  }
  const cached = authorizationLookups.get(key);
  if (cached && cached.expiresAt > now) return cached.pending;
  const pending = (async () => {
    let workspaceId: string | null;
    try {
      workspaceId = await currentProjectWorkspace(projectId);
    } catch (error) {
      console.error("Failed to validate project broadcast access:", error);
      return null;
    }
    let members = new Set<string>();
    let restricted = new Set<string>();
    let readers = new Set<string>();
    let apiKeys = new Map<string, string>();
    if (workspaceId) {
      try {
        const [rows, permitted] = await Promise.all([
          db
            .select({
              userId: workspaceUserTable.userId,
              role: workspaceUserTable.role,
            })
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
        ({ readers, apiKeys } = await getProjectReadAccess(
          workspaceId,
          recipients,
          rows,
        ));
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
    return { workspaceId, members, restricted, readers, apiKeys };
  })();
  authorizationLookups.set(key, {
    expiresAt: now + accessCacheTtlMs,
    pending,
  });
  return pending;
}
