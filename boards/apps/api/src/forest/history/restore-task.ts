import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { columnTable, taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import {
  publishTaskMutation,
  recordTaskMutation,
} from "../../task/controllers/task-mutation-effects";
import { assertTaskStatusTransition } from "../../task/controllers/closed-column-guard";
import { withLockedTask } from "../../task/controllers/with-locked-task";
import { assertValidTaskStatus } from "../../task/validate-task-fields";
import { assertAssignableUser } from "../../utils/assert-assignable-user";
import type { ForestActor } from "../actor";
import { ForestError } from "../forest-error";
import {
  decideRollback,
  type HistoryChanges,
  TASK_FIXED,
  withAutofill,
} from "./decide-rollback";
import {
  currentTaskFields,
  setHistoryActor,
  taskFields,
} from "./history-fields";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function projectColumn(
  tx: Tx,
  projectId: string,
  restore: { status?: string; columnId?: string | null },
) {
  const [column] = await tx
    .select({ id: columnTable.id, slug: columnTable.slug })
    .from(columnTable)
    .where(
      and(
        eq(columnTable.projectId, projectId),
        restore.status !== undefined
          ? eq(columnTable.slug, restore.status)
          : eq(columnTable.id, restore.columnId ?? ""),
      ),
    )
    .limit(1);
  return column;
}

const toDate = (value: string | null | undefined) =>
  value === undefined ? undefined : value === null ? null : new Date(value);

type TaskRow = typeof taskTable.$inferSelect;

// Writes recorded values back to a locked task with kaneo's own checks: the
// status must still exist, the assignee must still be assignable, activity
// fires as for any edit. One rollback and the rollback of an actor (R-023
// S43-1) share it; the caller holds the row lock and decided `values`.
export async function applyTaskRestore(
  tx: Tx,
  task: TaskRow,
  values: Record<string, unknown>,
  workspaceId: string,
  actor: ForestActor,
): Promise<TaskRow> {
  const parsed = taskFields.safeParse(values);
  if (!parsed.success) {
    throw new ForestError(
      "history_conflict",
      "the recorded values no longer fit the task",
    );
  }
  const restore = parsed.data;

  // The column follows the status, as in kaneo's update; a column restored
  // alone counts only while it is still in the project.
  if (restore.status !== undefined)
    await assertValidTaskStatus(restore.status, task.projectId, tx);
  const column =
    restore.status !== undefined || restore.columnId
      ? await projectColumn(tx, task.projectId, restore)
      : undefined;
  const columnId =
    restore.status !== undefined || restore.columnId
      ? (column?.id ?? null)
      : restore.columnId;
  // A rollback restores a status like any edit does, the column alone
  // included (its slug names the status): the Brevna guards apply first.
  const to = restore.status ?? column?.slug;
  if (to !== undefined && task.status === "closed" && to !== "closed") {
    throw new ForestError(
      "history_conflict",
      "откат недоступен: карточка в Брёвнах, статус не меняется",
    );
  }
  if (to !== undefined)
    await assertTaskStatusTransition(tx, [
      { taskId: task.id, from: task.status, to },
    ]);
  if (restore.assigneeId) {
    await assertAssignableUser(
      restore.assigneeId,
      workspaceId,
      task.projectId,
      tx,
    );
  }

  await setHistoryActor(tx, actor.id);
  const [updated] = await tx
    .update(taskTable)
    .set({
      title: restore.title,
      description: restore.description,
      status: restore.status,
      columnId,
      priority: restore.priority,
      userId: restore.assigneeId,
      startDate: toDate(restore.startDate),
      dueDate: toDate(restore.dueDate),
    })
    .where(eq(taskTable.id, task.id))
    .returning();
  if (!updated) throw new HTTPException(404, { message: "Task not found" });
  await recordTaskMutation(
    tx,
    task,
    { title: restore.title, dueDate: toDate(restore.dueDate) },
    actor.userId,
  );
  return updated;
}

// The live updates of a restored task, after the transaction commits.
export async function publishTaskRestore(
  before: TaskRow,
  after: TaskRow,
  actor: ForestActor,
) {
  await publishTaskMutation(before, after, actor.userId);
  await publishEvent("task.updated", {
    taskId: after.id,
    projectId: after.projectId,
    title: after.title,
    status: after.status,
    userId: actor.userId,
  });
}

// Undoes one task edit under the row lock.
export async function restoreTask(input: {
  taskId: string;
  workspaceId: string;
  changes: HistoryChanges;
  // The autofill the edit caused, undone with it (TB-69).
  autofill?: HistoryChanges;
  actor: ForestActor;
}) {
  const { taskId, actor } = input;
  const { before, after } = await withLockedTask(taskId, async (tx, task) => {
    const current = await currentTaskFields(tx, taskId);
    const decision = decideRollback(
      withAutofill(input.changes, input.autofill, current),
      current,
      TASK_FIXED,
    );
    if (!decision.ok)
      throw new ForestError("history_conflict", decision.reason);
    return applyTaskRestore(
      tx,
      task,
      decision.restore,
      input.workspaceId,
      actor,
    );
  });
  await publishTaskRestore(before, after, actor);
  return after;
}
