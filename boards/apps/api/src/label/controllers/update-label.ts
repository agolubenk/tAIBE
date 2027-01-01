import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { labelTable, projectTable, taskTable } from "../../database/schema";
import { isUniqueViolation } from "../../database/unique-violation";

import { publishEvent } from "../../events";
import { notifySyncWorkspaceLabelChanged } from "../../plugins/sync/workspace-label-changed";

function renameLabel(id: string, name: string, color: string) {
  return db.transaction(async (tx) => {
    const label = await tx.query.labelTable.findFirst({
      where: (label, { eq }) => eq(label.id, id),
    });

    if (!label) {
      throw new HTTPException(404, {
        message: "Label not found",
      });
    }

    if (label.deletionStartedAt)
      throw new HTTPException(409, {
        message: "This label is being deleted; resume its deletion instead",
      });

    if (label.name !== name) {
      if (label.taskId) {
        const takenOnTask = await tx.query.labelTable.findFirst({
          where: and(
            eq(labelTable.taskId, label.taskId),
            eq(labelTable.name, name),
          ),
        });
        if (takenOnTask)
          throw new HTTPException(409, {
            message: "This task already has a label with this name",
          });
      } else {
        const takenInWorkspace = await tx.query.labelTable.findFirst({
          where: and(
            eq(labelTable.workspaceId, label.workspaceId ?? ""),
            eq(labelTable.name, name),
            isNull(labelTable.taskId),
          ),
        });
        if (takenInWorkspace)
          throw new HTTPException(409, {
            message: "A label with this name already exists in the workspace",
          });
        // The cascade below renames every task copy of this label; a task that
        // already carries a label with the new name would break the pair's
        // (task_id, name) uniqueness.
        const otherCopy = alias(labelTable, "other_copy");
        const [collidingCopy] = await tx
          .select({ id: labelTable.id })
          .from(labelTable)
          .innerJoin(
            otherCopy,
            and(
              eq(otherCopy.taskId, labelTable.taskId),
              eq(otherCopy.name, name),
            ),
          )
          .where(
            and(
              eq(labelTable.workspaceId, label.workspaceId ?? ""),
              eq(labelTable.name, label.name),
              isNotNull(labelTable.taskId),
            ),
          )
          .limit(1);
        if (collidingCopy)
          throw new HTTPException(409, {
            message:
              "A task already has a label with this name: rename or remove that label first",
          });
      }
    }

    const [updatedLabel] = await tx
      .update(labelTable)
      .set({ name, color })
      .where(and(eq(labelTable.id, id), isNull(labelTable.deletionStartedAt)))
      .returning();

    if (!updatedLabel)
      throw new HTTPException(409, { message: "This label is being deleted" });

    // If this is a workspace-level label, cascade the changes to all
    // task-level copies so existing label assignments reflect the new color/name
    if (!label.taskId && label.workspaceId) {
      await tx
        .update(labelTable)
        .set({ name, color })
        .where(
          and(
            eq(labelTable.workspaceId, label.workspaceId),
            eq(labelTable.name, label.name),
            isNotNull(labelTable.taskId),
          ),
        );
    }

    // Workspace labels appear in every board's choices, including unassigned
    // labels. Publish only project IDs within this workspace after commit.
    const projects =
      !label.taskId && label.workspaceId
        ? await tx
            .select({ projectId: projectTable.id })
            .from(projectTable)
            .where(eq(projectTable.workspaceId, label.workspaceId))
        : await tx
            .selectDistinct({ projectId: taskTable.projectId })
            .from(labelTable)
            .innerJoin(taskTable, eq(labelTable.taskId, taskTable.id))
            .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
            .where(
              and(
                label.taskId
                  ? eq(labelTable.id, id)
                  : and(
                      eq(labelTable.workspaceId, label.workspaceId ?? ""),
                      eq(labelTable.name, name),
                    ),
                eq(projectTable.workspaceId, label.workspaceId ?? ""),
              ),
            );
    return { updatedLabel, projects, original: label };
  });
}

async function updateLabel(id: string, name: string, color: string) {
  let result: Awaited<ReturnType<typeof renameLabel>>;
  try {
    result = await renameLabel(id, name, color);
  } catch (error) {
    // A concurrent rename can still land on the unique indexes after the
    // checks above; the person gets the same refusal instead of a 500.
    if (isUniqueViolation(error))
      throw new HTTPException(409, {
        message: "A label with this name already exists",
      });
    throw error;
  }
  for (const { projectId } of result.projects) {
    await publishEvent("project.updated", { projectId });
  }
  if (result.original.name !== name) {
    if (!result.original.taskId && result.original.workspaceId)
      await notifySyncWorkspaceLabelChanged(result.original.workspaceId, id, {
        publishProjectUpdates: false,
      });
    else if (result.original.taskId)
      for (const { projectId } of result.projects)
        await publishEvent("task.labels_updated", {
          projectId,
          taskId: result.original.taskId,
        });
  }
  return result.updatedLabel;
}

export default updateLabel;
