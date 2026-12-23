import { and, eq } from "drizzle-orm";
import db from "../../../database";
import { externalLinkTable } from "../../../database/schema";
import { publishEvent } from "../../../events";
import { updateExternalLink } from "../services/link-manager";
import { findAllIntegrationsByRepo } from "../services/task-service";
import { withIntegrationLink } from "../services/with-integration-link";
import { parseLinkMetadata } from "../utils/parse-link-metadata";

type RepoPayload = Parameters<typeof findAllIntegrationsByRepo>[0];

// Merges a metadata patch into every link of this pull request (each
// integration of the repository, each task that links it), under the link
// lock, and tells the board. updateExternalLink keeps the keys that the patch
// does not name. patch() sees the stored metadata, so it can decide on it.
// One failed link does not stop the others; the failure is thrown at the end.
export async function patchPullRequestLink(
  payload: RepoPayload,
  pullNumber: number,
  patch: (stored: Record<string, unknown>) => Record<string, unknown> | null,
) {
  const errors: unknown[] = [];
  for (const integration of await findAllIntegrationsByRepo(payload)) {
    const links = await db.query.externalLinkTable.findMany({
      where: and(
        eq(externalLinkTable.integrationId, integration.id),
        eq(externalLinkTable.resourceType, "pull_request"),
        eq(externalLinkTable.externalId, pullNumber.toString()),
      ),
    });
    for (const link of links) {
      try {
        await withIntegrationLink(
          link,
          integration,
          async (database, afterCommit, locked) => {
            const next = patch(
              parseLinkMetadata(locked.metadata, {
                externalLinkId: link.id,
                source: "pull_request_review",
              }),
            );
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
      } catch (error) {
        console.error("Failed to patch a pull request link", {
          externalLinkId: link.id,
          error,
        });
        errors.push(error);
      }
    }
  }
  if (errors.length) throw errors[0];
}
