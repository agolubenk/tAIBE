import { and, eq, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { ApiError } from "../errors/api-error";
import { isAgentGrantablePermission } from "./allowlist";
import { agentOwnerAllowed } from "./granted-permissions";

export type AgentGrant = {
  agentId: string;
  permission: string;
  grantedBy: string | null;
  createdAt: Date;
};

const grantColumns = {
  agentId: schema.agentGrantTable.userId,
  permission: schema.agentGrantTable.permission,
  grantedBy: schema.agentGrantTable.grantedBy,
  createdAt: schema.agentGrantTable.createdAt,
};

export async function listAgentGrants(
  workspaceId: string,
): Promise<AgentGrant[]> {
  return db
    .select(grantColumns)
    .from(schema.agentGrantTable)
    .where(eq(schema.agentGrantTable.workspaceId, workspaceId));
}

export async function grantAgentPermission(input: {
  workspaceId: string;
  agentId: string;
  permission: string;
  grantedBy: string;
}): Promise<AgentGrant> {
  const { workspaceId, agentId, permission, grantedBy } = input;
  if (!isAgentGrantablePermission(permission)) {
    throw new HTTPException(400, {
      message: `"${permission}" cannot be granted to an agent`,
    });
  }
  await assertActiveAgentMember(agentId, workspaceId);
  const allowed = await agentOwnerAllowed(
    agentId,
    workspaceId,
    new Set([permission]),
  );
  if (!allowed.has(permission)) {
    throw new ApiError(403, {
      message:
        "The agent's owner does not hold this permission in the workspace",
      code: "AGENT_OWNER_CANNOT",
    });
  }
  const [inserted] = await db
    .insert(schema.agentGrantTable)
    .values({ workspaceId, userId: agentId, permission, grantedBy })
    .onConflictDoNothing()
    .returning(grantColumns);
  const [row] =
    inserted !== undefined
      ? [inserted]
      : await db
          .select(grantColumns)
          .from(schema.agentGrantTable)
          .where(
            and(
              eq(schema.agentGrantTable.workspaceId, workspaceId),
              eq(schema.agentGrantTable.userId, agentId),
              eq(schema.agentGrantTable.permission, permission),
            ),
          )
          .limit(1);
  if (!row) {
    throw new HTTPException(500, { message: "Failed to grant the permission" });
  }
  return row;
}

export async function revokeAgentPermission(input: {
  workspaceId: string;
  agentId: string;
  permission: string;
}): Promise<boolean> {
  const { workspaceId, agentId, permission } = input;
  if (!isAgentGrantablePermission(permission)) return false;
  const removed = await db
    .delete(schema.agentGrantTable)
    .where(
      and(
        eq(schema.agentGrantTable.workspaceId, workspaceId),
        eq(schema.agentGrantTable.userId, agentId),
        eq(schema.agentGrantTable.permission, permission),
      ),
    )
    .returning({ id: schema.agentGrantTable.id });
  return removed.length > 0;
}

async function assertActiveAgentMember(
  agentId: string,
  workspaceId: string,
): Promise<void> {
  const [row] = await db
    .select({ userId: schema.userTable.id })
    .from(schema.userTable)
    .innerJoin(
      schema.workspaceUserTable,
      and(
        eq(schema.workspaceUserTable.workspaceId, workspaceId),
        eq(schema.workspaceUserTable.userId, schema.userTable.id),
      ),
    )
    .innerJoin(
      schema.agentProfileTable,
      eq(schema.agentProfileTable.userId, schema.userTable.id),
    )
    .where(
      and(
        eq(schema.userTable.id, agentId),
        eq(schema.userTable.role, "agent"),
        isNull(schema.agentProfileTable.disabledAt),
      ),
    )
    .limit(1);
  if (!row) {
    throw new HTTPException(404, {
      message: "Agent not found in this workspace",
    });
  }
}
