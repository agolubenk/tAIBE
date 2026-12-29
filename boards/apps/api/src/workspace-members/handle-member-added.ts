import { runInBackground } from "../events/in-flight";
import { syncWorkspaceSeats } from "../billing/controllers/sync-seats";
import { publishMemberProjects } from "../project-access/publish-member-projects";

export async function handleMemberAdded(workspaceId: string, userId: string) {
  await publishMemberProjects(workspaceId, userId).catch((error) => {
    console.error("Project member refresh failed:", error);
  });
  runInBackground(
    "Seat sync after member add failed:",
    syncWorkspaceSeats(workspaceId),
  );
}
