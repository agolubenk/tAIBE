import { acceptsIssue, readSyncRules } from "../../plugins/sync/rules";
import { createId } from "@paralleldrive/cuid2";
import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { publishEvent } from "../../events";
import {
  githubImportTable,
  integrationTable,
  projectTable,
} from "../../database/schema";
import { getVerifiedInstallationOctokit } from "../../plugins/github/utils/github-app";
import { withGithubImportLock } from "../import-lock";
import {
  fetchImportPage,
  IMPORT_PAGES_PER_REQUEST,
  issuesPageSchema,
} from "../import-pages";
import { importProgress, initialImportState } from "../import-state";
import { applyPage } from "./import-issue-page";
import { conflict, type ImportEvent, readConfig } from "./import-issue-status";

export async function importIssues(projectId: string, runId?: string) {
  return withGithubImportLock(projectId, async () => {
    const project = await db.query.projectTable.findFirst({
      where: eq(projectTable.id, projectId),
    });
    if (!project)
      throw new HTTPException(404, { message: "Project not found" });
    const integration = await db.query.integrationTable.findFirst({
      where: and(
        eq(integrationTable.projectId, projectId),
        eq(integrationTable.type, "github"),
      ),
    });
    if (!integration)
      throw new HTTPException(404, { message: "GitHub integration not found" });
    const config = readConfig(integration);
    const repositoryId = config.repositoryId;
    if (!repositoryId) throw conflict();
    let run = await db.query.githubImportTable.findFirst({
      where: eq(githubImportTable.integrationId, integration.id),
    });
    if (
      runId &&
      (!run || run.runId !== runId || run.state.repositoryId !== repositoryId)
    )
      throw conflict();
    if (runId && run?.state.phase === "complete")
      return importProgress(run.runId, run.state);
    if (
      !run ||
      run.state.phase === "complete" ||
      run.state.repositoryId !== repositoryId
    ) {
      const [created] = await db
        .insert(githubImportTable)
        .values({
          integrationId: integration.id,
          state: initialImportState(repositoryId),
        })
        .onConflictDoUpdate({
          target: githubImportTable.integrationId,
          set: {
            runId: createId(),
            state: initialImportState(repositoryId),
            updatedAt: new Date(),
          },
        })
        .returning();
      run = created;
    }
    if (!run) throw new Error("Failed to start import");
    let octokit: Awaited<ReturnType<typeof getVerifiedInstallationOctokit>>;
    try {
      octokit = await getVerifiedInstallationOctokit(config, true);
    } catch {
      throw new HTTPException(502, {
        message:
          "GitHub repository could not be verified; check the integration and resume",
      });
    }
    for (
      let page = 0;
      page < IMPORT_PAGES_PER_REQUEST && run.state.phase !== "complete";
      page++
    ) {
      let payload: unknown;
      try {
        payload = await fetchImportPage(octokit, config, run.state);
      } catch {
        throw new HTTPException(502, {
          message: "GitHub import paused; retry to resume saved progress",
        });
      }
      const rules = readSyncRules(integration.config);
      let admitted = rules !== null;
      let scopeLabels: unknown = [];
      if (
        run.state.phase === "issues" &&
        (rules?.incoming.mode === "labels" || rules?.outgoing.mode === "labels")
      ) {
        const parsed = issuesPageSchema.safeParse(payload);
        const issue = parsed.success
          ? parsed.data.repository.issues.nodes[0]
          : undefined;
        if (issue) {
          try {
            const remote = await octokit.rest.issues.get({
              owner: config.repositoryOwner,
              repo: config.repositoryName,
              issue_number: issue.number,
              request: { timeout: 10_000 },
            });
            scopeLabels = remote.data.labels;
            admitted = acceptsIssue(integration.config, scopeLabels);
          } catch {
            throw new HTTPException(502, {
              message:
                "Issue labels could not be read; resume the import later",
            });
          }
        }
      }
      const currentRun: typeof githubImportTable.$inferSelect = run;
      const notifications = new Map<
        string,
        { type: ImportEvent; taskId: string }
      >();
      run = await db.transaction(async (tx) => {
        const [currentProject] = await tx
          .select()
          .from(projectTable)
          .where(
            and(
              eq(projectTable.id, project.id),
              eq(projectTable.workspaceId, project.workspaceId),
            ),
          )
          .for("key share");
        if (!currentProject) throw conflict();
        // Serialize against integration changes and webhook issue creation. No
        // provider request is made while this transaction holds row locks.
        const [currentIntegration] = await tx
          .select()
          .from(integrationTable)
          .where(eq(integrationTable.id, integration.id))
          .for("update");
        if (
          !currentIntegration ||
          currentIntegration.config !== integration.config ||
          !currentIntegration.isActive
        )
          throw conflict();
        const state = structuredClone(currentRun.state);
        await applyPage(
          tx,
          payload,
          state,
          integration.id,
          project,
          config,
          (taskId, ...types) => {
            for (const type of types)
              notifications.set(`${type}:${taskId}`, { type, taskId });
          },
          admitted,
          scopeLabels,
        );
        const [saved] = await tx
          .update(githubImportTable)
          .set({ state })
          .where(
            and(
              eq(githubImportTable.integrationId, integration.id),
              eq(githubImportTable.runId, currentRun.runId),
            ),
          )
          .returning();
        if (!saved) throw conflict();
        return saved;
      });
      // Each bounded page is durable before other clients refresh, including
      // continuation pages that change labels, comments or linked resources.
      for (const { type, taskId } of notifications.values())
        await publishEvent(type, { projectId, taskId });
      await publishEvent("project.updated", { projectId });
    }
    return importProgress(run.runId, run.state);
  });
}
