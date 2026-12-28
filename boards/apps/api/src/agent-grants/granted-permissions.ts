import { and, eq, inArray } from "drizzle-orm";
import db, { schema } from "../database";
import { hasInstanceAdminRole } from "../utils/instance-admin-role";
import { rolesAllow } from "../utils/role-permissions";
import { splitRoles } from "../utils/split-roles";
import { isAgentGrantablePermission } from "./allowlist";

// What an agent may do in one workspace beyond the static agent role: rows of
// `agent_grant`, still backed by an active membership, an agent account, and
// the agent owner's own right in that workspace (R-010 — an agent never
// outranks its owner). Read on every check, so revoking a row or demoting
// the owner takes effect at once.
export async function grantedAgentPermissions(
  agentId: string,
  workspaceId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ permission: schema.agentGrantTable.permission })
    .from(schema.agentGrantTable)
    .innerJoin(
      schema.workspaceUserTable,
      and(
        eq(
          schema.workspaceUserTable.workspaceId,
          schema.agentGrantTable.workspaceId,
        ),
        eq(schema.workspaceUserTable.userId, schema.agentGrantTable.userId),
      ),
    )
    .innerJoin(
      schema.userTable,
      and(
        eq(schema.userTable.id, schema.agentGrantTable.userId),
        eq(schema.userTable.role, "agent"),
      ),
    )
    .where(
      and(
        eq(schema.agentGrantTable.workspaceId, workspaceId),
        eq(schema.agentGrantTable.userId, agentId),
      ),
    );
  const granted = new Set(
    rows.map((row) => row.permission).filter(isAgentGrantablePermission),
  );
  if (granted.size === 0) return new Set();
  const ownerId = await agentOwnerId(agentId);
  if (!ownerId) return new Set();
  return ownerAllowed(ownerId, workspaceId, granted);
}

export async function agentOwnerAllowed(
  agentId: string,
  workspaceId: string,
  permissions: ReadonlySet<string>,
): Promise<Set<string>> {
  const ownerId = await agentOwnerId(agentId);
  if (!ownerId) return new Set();
  return ownerAllowed(ownerId, workspaceId, permissions);
}

async function agentOwnerId(agentId: string): Promise<string | null> {
  const [profile] = await db
    .select({ ownerId: schema.agentProfileTable.ownerId })
    .from(schema.agentProfileTable)
    .where(eq(schema.agentProfileTable.userId, agentId))
    .limit(1);
  return profile?.ownerId ?? null;
}

async function ownerAllowed(
  ownerId: string,
  workspaceId: string,
  permissions: ReadonlySet<string>,
): Promise<Set<string>> {
  const [owner] = await db
    .select({
      instanceRole: schema.userTable.role,
      memberRole: schema.workspaceUserTable.role,
    })
    .from(schema.userTable)
    .leftJoin(
      schema.workspaceUserTable,
      and(
        eq(schema.workspaceUserTable.workspaceId, workspaceId),
        eq(schema.workspaceUserTable.userId, ownerId),
      ),
    )
    .where(eq(schema.userTable.id, ownerId))
    .limit(1);
  if (!owner || owner.instanceRole === "agent") return new Set();
  if (hasInstanceAdminRole(owner.instanceRole)) return new Set(permissions);
  if (!owner.memberRole) return new Set();

  const roles = splitRoles(owner.memberRole);
  const stored = roles.length
    ? await db
        .select({
          role: schema.workspaceRoleTable.role,
          permission: schema.workspaceRoleTable.permission,
        })
        .from(schema.workspaceRoleTable)
        .where(
          and(
            eq(schema.workspaceRoleTable.workspaceId, workspaceId),
            inArray(schema.workspaceRoleTable.role, roles),
          ),
        )
    : [];

  const allowed = new Set<string>();
  for (const permission of permissions) {
    const separator = permission.indexOf(":");
    if (separator < 1) continue;
    const resource = permission.slice(0, separator);
    const action = permission.slice(separator + 1);
    if (rolesAllow(roles, stored, { [resource]: [action] })) {
      allowed.add(permission);
    }
  }
  return allowed;
}
