import { asc, eq } from "drizzle-orm";
import db from "../database";
import {
  userTable,
  workspaceTable,
  workspaceUserTable,
} from "../database/schema";
import {
  type ApiKeyWorkspaceScope,
  scopeAllowsWorkspace,
} from "./api-key-workspace-scope";
import { hasInstanceAdminRole } from "./instance-admin-role";

const HINT_LIMIT = 20;

export type WorkspaceHint = { id: string; slug: string; name: string };

// Workspaces the caller may use, for error messages that name the valid ids.
// Only the caller's own workspaces are listed: a foreign one stays hidden.
export async function accessibleWorkspaces(
  userId: string,
  scope?: ApiKeyWorkspaceScope,
): Promise<WorkspaceHint[]> {
  const [user] = await db
    .select({ role: userTable.role })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .limit(1);

  const columns = {
    id: workspaceTable.id,
    slug: workspaceTable.slug,
    name: workspaceTable.name,
  };

  const rows = hasInstanceAdminRole(user?.role)
    ? await db
        .select(columns)
        .from(workspaceTable)
        .orderBy(asc(workspaceTable.name))
    : await db
        .select(columns)
        .from(workspaceTable)
        .innerJoin(
          workspaceUserTable,
          eq(workspaceUserTable.workspaceId, workspaceTable.id),
        )
        .where(eq(workspaceUserTable.userId, userId))
        .orderBy(asc(workspaceTable.name));

  return rows
    .filter((row) => scopeAllowsWorkspace(scope, row.id))
    .slice(0, HINT_LIMIT);
}

export function workspaceHintsMessage(hints: WorkspaceHint[]): string {
  if (hints.length === 0) return "";
  const list = hints.map((hint) => `${hint.id} (${hint.slug})`).join(", ");
  return ` Available workspaces (workspaceId, slug): ${list}.`;
}
