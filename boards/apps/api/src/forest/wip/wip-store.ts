import { and, eq, sql } from "drizzle-orm";
import db from "../../database";
import { projectTable, taskTable } from "../../database/schema";
import { readPipelineSettings } from "../../pipeline-settings/store";
import { type WipCard, wipStatus } from "./wip-limit";

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

const blockingExpression = sql<boolean>`exists (select 1 from task_relation r where r.source_task_id = ${taskTable.id} and r.relation_type = 'blocks')`;

export async function inProgressCards(
  workspaceId: string,
  executor: Executor = db,
): Promise<WipCard[]> {
  const rows = await executor
    .select({
      id: taskTable.id,
      number: taskTable.number,
      priority: taskTable.priority,
      blocking: blockingExpression,
    })
    .from(taskTable)
    .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
    .where(
      and(
        eq(projectTable.workspaceId, workspaceId),
        eq(taskTable.status, "in-progress"),
      ),
    );
  return rows.map((row) => ({ ...row, blocking: Boolean(row.blocking) }));
}

export async function countInProgress(
  workspaceId: string,
  executor: Executor = db,
): Promise<number> {
  const [row] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(taskTable)
    .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
    .where(
      and(
        eq(projectTable.workspaceId, workspaceId),
        eq(taskTable.status, "in-progress"),
      ),
    );
  return Number(row?.count ?? 0);
}

export async function getWipStatus(
  workspaceId: string,
  executor: Executor = db,
) {
  const [settings, cards] = await Promise.all([
    readPipelineSettings(workspaceId, executor),
    inProgressCards(workspaceId, executor),
  ]);
  return wipStatus(cards, settings.wip);
}

export async function workspaceOfProject(
  projectId: string,
  executor: Executor = db,
): Promise<string | null> {
  const [row] = await executor
    .select({ workspaceId: projectTable.workspaceId })
    .from(projectTable)
    .where(eq(projectTable.id, projectId))
    .limit(1);
  return row?.workspaceId ?? null;
}
