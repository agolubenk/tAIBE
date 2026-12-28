import { and, asc, eq, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { columnTable, taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import { assertStatusMayChange } from "../../forest/permanence/permanent-status";
import { assertWipEnteringCountForWorkspace } from "../../forest/wip/wip-guard";
import { raiseRelatedPriorities } from "../../forest/wip/raise-related";
import { workspaceOfProject } from "../../forest/wip/wip-store";
import { assertValidTaskStatus } from "../validate-task-fields";
import { getSubtaskParentProjects } from "../get-subtask-parent-projects";
import { publishTaskMutation } from "./task-mutation-effects";

export type BulkTask = {
  id: string;
  projectId: string;
};

// TB-45 rule 1 and the Brevna guards (spec R-007, D-011) apply to bulk
// moves as they do to a single card; the caller has already checked access.
export async function bulkUpdateStatus({
  tasks,
  value,
  userId,
}: {
  tasks: BulkTask[];
  value: string;
  userId: string;
}) {
  const foundIds = tasks.map((t) => t.id);
  if (!value) {
    throw new HTTPException(400, { message: "Status value is required" });
  }
  const projectIds = [...new Set(tasks.map((t) => t.projectId))];

  // Validate every project's destination before the first write.
  const destinations = new Map<string, string | null>();
  for (const projectId of projectIds) {
    await assertValidTaskStatus(value, projectId);
    const column = await db.query.columnTable.findFirst({
      where: and(
        eq(columnTable.projectId, projectId),
        eq(columnTable.slug, value),
      ),
    });
    destinations.set(projectId, column?.id ?? null);
  }
  const { updatedTasks, beforeById } = await db.transaction(async (tx) => {
    const before = await tx
      .select({ id: taskTable.id, status: taskTable.status })
      .from(taskTable)
      .where(inArray(taskTable.id, foundIds))
      .orderBy(asc(taskTable.id))
      .for("update");
    const beforeById = new Map(before.map((task) => [task.id, task]));
    await assertStatusMayChange(
      tx,
      before.map((task) => ({
        taskId: task.id,
        from: task.status,
        to: value,
      })),
    );
    if (value === "in-progress") {
      const enteringByWorkspace = new Map<string, number>();
      for (const task of tasks) {
        if (beforeById.get(task.id)?.status === "in-progress") continue;
        const workspaceId = await workspaceOfProject(task.projectId, tx);
        if (!workspaceId) continue;
        enteringByWorkspace.set(
          workspaceId,
          (enteringByWorkspace.get(workspaceId) ?? 0) + 1,
        );
      }
      for (const [workspaceId, count] of enteringByWorkspace) {
        await assertWipEnteringCountForWorkspace(tx, workspaceId, count);
      }
    }
    // Brevna guards (spec R-007, D-011): bulk moves obey the same rules —
    // into closed only from done, and closed cards never move again.
    if (value === "closed") {
      const offender = before.find(
        (task) => task.status !== "done" && task.status !== "closed",
      );
      if (offender) {
        throw new HTTPException(409, {
          message: "Брёвна принимают только из Done",
        });
      }
    } else {
      const offender = before.find((task) => task.status === "closed");
      if (offender) {
        throw new HTTPException(409, {
          message: "Карточка в Брёвнах — терминальный статус",
        });
      }
    }
    const result: Array<{
      id: string;
      projectId: string;
      status: string;
      title: string;
      userId: string | null;
      priority: string;
    }> = [];
    for (const projectId of projectIds) {
      const projectTaskIds = tasks
        .filter((task) => task.projectId === projectId)
        .map((task) => task.id);
      const changed = await tx
        .update(taskTable)
        .set({
          status: value,
          columnId: destinations.get(projectId) ?? null,
        })
        .where(
          and(
            inArray(taskTable.id, projectTaskIds),
            eq(taskTable.projectId, projectId),
          ),
        )
        .returning({
          id: taskTable.id,
          projectId: taskTable.projectId,
          status: taskTable.status,
          title: taskTable.title,
          userId: taskTable.userId,
          priority: taskTable.priority,
        });
      if (value === "in-progress") {
        for (const task of changed) {
          if (beforeById.get(task.id)?.status !== "in-progress") {
            await raiseRelatedPriorities(tx, task);
          }
        }
      }
      if (changed.length !== projectTaskIds.length)
        throw new HTTPException(409, {
          message: "Tasks changed projects; retry the operation",
        });
      result.push(...changed);
    }
    return { updatedTasks: result, beforeById };
  });
  const parentProjects = await getSubtaskParentProjects(foundIds);
  await publishEvent("subtask-parents.refresh", {
    projects: parentProjects,
  });
  for (const updatedTask of updatedTasks) {
    const before = beforeById.get(updatedTask.id)!;
    await publishTaskMutation(before, updatedTask, userId, {
      fields: ["status"],
      skipRelationRefresh: true,

      skipSubtaskParentRefresh: true,
    });
    if (before.status === updatedTask.status)
      await publishEvent("task.updated", {
        taskId: updatedTask.id,
        projectId: updatedTask.projectId,
        userId,
      });
  }
  for (const projectId of projectIds)
    await publishEvent("task-relation.refresh", { projectId, userId });
  return updatedTasks.length;
}
