import { and, eq } from "drizzle-orm";
import db from "../../../database";
import { externalLinkTable } from "../../../database/schema";
import { publishEvent } from "../../../events";
import { updateExternalLink } from "../services/link-manager";
import { findAllIntegrationsByRepo } from "../services/task-service";
import { withIntegrationLink } from "../services/with-integration-link";

type RepoPayload = Parameters<typeof findAllIntegrationsByRepo>[0];

// Merges a metadata patch into every link of this pull request (one per
// integration of the repository), under the link lock, and tells the board.
// patch() sees the stored metadata, so it can decide on what is there.
export async function patchPullRequestLink(
  payload: RepoPayload,
  pullNumber: number,
  patch: (stored: Record<string, unknown>) => Record<string, unknown> | null,
) {
  const integrations = await findAllIntegrationsByRepo(payload);
  for (const integration of integrations) {
    const link = await db.query.externalLinkTable.findFirst({
      where: and(
        eq(externalLinkTable.integrationId, integration.id),
        eq(externalLinkTable.resourceType, "pull_request"),
        eq(externalLinkTable.externalId, pullNumber.toString()),
      ),
    });
    if (!link) continue;
    await withIntegrationLink(
      link,
      integration,
      async (database, afterCommit, locked) => {
        let stored: Record<string, unknown> = {};
        try {
          stored = locked.metadata ? JSON.parse(locked.metadata) : {};
        } catch {
          stored = {};
        }
        const next = patch(stored);
        if (!next) return;
        await updateExternalLink(link.id, { metadata: next }, database);
        afterCommit(() =>
          publishEvent("task.updated", {
            projectId: integration.projectId,
            taskId: link.taskId,
          }),
        );
      },
    );
  }
}
