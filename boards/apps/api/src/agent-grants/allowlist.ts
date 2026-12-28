import type { PermissionMap } from "../utils/role-permissions";

// The only actions an agent may be granted beyond its static role. Granting
// another action takes a deliberate change here, grant-time validation and
// tests; an arbitrary permission row is ignored on read as well.
export const AGENT_GRANTABLE_PERMISSIONS = ["task:assign"] as const;
export type AgentGrantablePermission =
  (typeof AGENT_GRANTABLE_PERMISSIONS)[number];

const grantable = new Set<string>(AGENT_GRANTABLE_PERMISSIONS);

export function isAgentGrantablePermission(
  permission: string,
): permission is AgentGrantablePermission {
  return grantable.has(permission);
}

export function permissionKey(resource: string, action: string): string {
  return `${resource}:${action}`;
}

export function grantableOnly(permissions: PermissionMap): boolean {
  const entries = Object.entries(permissions);
  return (
    entries.length > 0 &&
    entries.every(
      ([resource, actions]) =>
        actions.length > 0 &&
        actions.every((action) =>
          isAgentGrantablePermission(permissionKey(resource, action)),
        ),
    )
  );
}

export function grantCovers(
  granted: ReadonlySet<string>,
  permissions: PermissionMap,
): boolean {
  const entries = Object.entries(permissions);
  if (entries.length === 0) return false;
  return entries.every(
    ([resource, actions]) =>
      actions.length > 0 &&
      actions.every((action) => granted.has(permissionKey(resource, action))),
  );
}
