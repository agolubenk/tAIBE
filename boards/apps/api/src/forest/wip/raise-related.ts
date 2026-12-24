import { and, eq, inArray, sql } from "drizzle-orm";
import db from "../../database";
import { projectTable, taskTable } from "../../database/schema";
import type { ForestActor } from "../actor";
import { writeJournal } from "../journal";
import { publishTaskMutation } from "../../task/controllers/task-mutation-effects";
import { priorityRank, raisesPriority } from "./wip-limit";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// The server's own actor for the automatic priority raise: no route and no
// token resolves to it.
export const WIP_ACTOR: ForestActor = {
  kind: "system",
  id: "wip-limit",
  name: "t-boards (WIP)",
  userId: "",
};

// TB-268 rule 3: a card taken into «в работе» raises the priority of its
// tree and of the sector's trees to its own — only upwards, journaled per
// card. Related cards are found through subtask links (the tree) and
// blocks/related links (the sector's roots).
const RELATED_MAX = 500;

export async function relatedCards(
  taskId: string,
  workspaceId: string,
  tx: Tx,
) {
  const result = await tx.execute<{
    id: string;
    priority: string;
    number: number | null;
    title: string;
    project_id: string;
  }>(sql`
    WITH RECURSIVE
      anc(id) AS (
        SELECT ${taskId}::text
        UNION
        SELECT r.source_task_id
        FROM task_relation r
        JOIN anc ON r.target_task_id = anc.id
        WHERE r.relation_type = 'subtask'
      ),
      roots AS (
        SELECT a.id
        FROM anc a
        WHERE NOT EXISTS (
          SELECT 1 FROM task_relation p
          WHERE p.target_task_id = a.id AND p.relation_type = 'subtask'
        )
      ),
      sector_roots AS (
        SELECT st2.task_id AS id
        FROM sector_tree st2
        JOIN sector s ON s.id = st2.sector_id
        WHERE s.status = 'active'
          AND st2.sector_id IN (
            SELECT st.sector_id FROM sector_tree st
            WHERE st.task_id IN (SELECT id FROM roots)
          )
      ),
      linked_roots AS (
        SELECT r.target_task_id AS id
        FROM task_relation r
        JOIN roots ON r.source_task_id = roots.id
        WHERE r.relation_type IN ('blocks', 'related')
        UNION
        SELECT r.source_task_id AS id
        FROM task_relation r
        JOIN roots ON r.target_task_id = roots.id
        WHERE r.relation_type IN ('blocks', 'related')
      ),
      all_roots AS (
        SELECT id FROM roots
        UNION SELECT id FROM sector_roots
        UNION SELECT id FROM linked_roots
      ),
      tree(id) AS (
        SELECT id FROM all_roots
        UNION
        SELECT r.target_task_id
        FROM task_relation r
        JOIN tree ON r.source_task_id = tree.id
        WHERE r.relation_type = 'subtask'
      )
    SELECT t.id, t.priority, t.number, t.title, t.project_id
    FROM tree
    JOIN task t ON t.id = tree.id
    JOIN project p ON p.id = t.project_id
    WHERE p.workspace_id = ${workspaceId}
      AND t.id <> ${taskId}
      AND t.status <> 'closed'
    LIMIT ${RELATED_MAX + 1}
    FOR UPDATE OF t SKIP LOCKED
  `);
  return [...result.rows].slice(0, RELATED_MAX).map((row) => ({
    id: row.id,
    priority: row.priority,
    number: row.number === null ? null : Number(row.number),
    title: row.title,
    projectId: row.project_id,
  }));
}

export async function raiseRelatedPriorities(
  tx: Tx,
  taken: { id: string; projectId: string; priority: string },
) {
  const [project] = await tx
    .select({ workspaceId: projectTable.workspaceId })
    .from(projectTable)
    .where(eq(projectTable.id, taken.projectId))
    .limit(1);
  if (!project) return [];
  const related = await relatedCards(taken.id, project.workspaceId, tx);
  const raised: { id: string; from: string; to: string }[] = [];
  const lowerPriorityValues = [
    "urgent",
    "high",
    "medium",
    "low",
    "no-priority",
  ].filter((value) => priorityRank(value) > priorityRank(taken.priority));
  for (const card of related) {
    if (!raisesPriority(card.priority, taken.priority)) continue;
    const [updated] = await tx
      .update(taskTable)
      .set({ priority: taken.priority })
      .where(
        and(
          eq(taskTable.id, card.id),
          inArray(taskTable.priority, lowerPriorityValues),
        ),
      )
      .returning();
    if (!updated) continue;
    await writeJournal(
      {
        workspaceId: project.workspaceId,
        actor: WIP_ACTOR,
        action: "wip.raise_priority",
        targetType: "task",
        targetId: card.id,
        outcome: "allowed",
        detail: `card ${taken.id} taken into «в работе»: priority ${card.priority} → ${taken.priority}`,
      },
      tx,
    );
    await publishTaskMutation(
      {
        id: card.id,
        projectId: card.projectId,
        title: card.title,
        priority: card.priority,
      },
      updated,
      undefined,
      { fields: ["priority"] },
    );
    raised.push({ id: card.id, from: card.priority, to: taken.priority });
  }
  return raised;
}
