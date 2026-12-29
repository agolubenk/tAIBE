import { and, eq, inArray } from "drizzle-orm";
import db from "../../database";
import { projectTable, taskTable } from "../../database/schema";

export type CardRef = {
  taskId: string;
  number: number | null;
  title: string;
  projectId: string;
};

// The cards an answer names, with what the panel needs to show and link them
// (TB-43 S43-2): one query, in the order of first mention. A card deleted
// since, or of another workspace, is left out.
export async function loadCardRefs(
  workspaceId: string,
  taskIds: Iterable<string>,
): Promise<CardRef[]> {
  const ids = [...new Set(taskIds)];
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      taskId: taskTable.id,
      number: taskTable.number,
      title: taskTable.title,
      projectId: taskTable.projectId,
    })
    .from(taskTable)
    .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
    .where(
      and(
        inArray(taskTable.id, ids),
        eq(projectTable.workspaceId, workspaceId),
      ),
    );
  const byId = new Map(rows.map((row) => [row.taskId, row]));
  return ids.flatMap((id) => {
    const ref = byId.get(id);
    return ref ? [ref] : [];
  });
}
