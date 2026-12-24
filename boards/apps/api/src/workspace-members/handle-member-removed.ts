import { syncWorkspaceSeats } from "../billing/controllers/sync-seats";
import { removeOwnerAgents } from "../agent-identity/owner-agents";
import { publishEvent } from "../events";
import { runInBackground } from "../events/in-flight";
import { clearMemberProjectAccess } from "../project-access/clear-member-project-access";
import { hasInstanceAdminRole } from "../utils/instance-admin-role";
import { revokeWorkspaceConnections } from "../ws";

export async function handleMemberRemoved(removal: {
  workspaceId: string;
  userId: string;
  userRole: string | null | undefined;
}) {
  const { workspaceId, userId, userRole } = removal;
  await clearMemberProjectAccess(workspaceId, userId).catch((error) => {
    console.error("Project access cleanup failed:", error);
  });
  // R-010: an agent never stays where its owner no longer is.
  await removeOwnerAgents(workspaceId, userId).catch((error) => {
    console.error("Agent membership cleanup failed:", error);
  });
  await publishEvent("project_members.updated", { workspaceId });
  if (!hasInstanceAdminRole(userRole)) {
    await revokeWorkspaceConnections(userId, workspaceId, {
      role: userRole ?? null,
    });
  }
  runInBackground(
    "Seat sync after member remove failed:",
    syncWorkspaceSeats(workspaceId),
  );
}
