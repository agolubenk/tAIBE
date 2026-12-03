import { sql } from "drizzle-orm";
import db from "../../database";
import { projectAccessCondition } from "../../project-access/project-access-condition";
import { chainToRoot } from "../tree/card-place";
import { CONTEXT_LIMITS } from "./context-sections";
import type { KnownIssueRow } from "./known-issues";

// Accepted cards (R-104) in the card's tree and in the other trees of the
// active sectors that hold it (TB-45 rule 9): own tree first, then the
// sooner review. Cards of other trees are not added: every pack carries the
// section, and an accepted problem of another tree does not help the agent.
// The card itself is left out; cards the caller may not open are left out.
export async function loadKnownIssues(
  taskId: string,
  workspaceId: string,
  userId: string,
): Promise<KnownIssueRow[]> {
  const chain = await chainToRoot(taskId);
  const rootId = chain.at(-1) ?? taskId;
  const result = await db.execute<KnownIssueRow>(sql`
    WITH RECURSIVE roots(task_id, own) AS (
      SELECT ${rootId}::text, true
      UNION
      SELECT other.task_id, false
      FROM sector_tree mine
      JOIN sector s ON s.id = mine.sector_id
      JOIN sector_tree other ON other.sector_id = mine.sector_id
      WHERE mine.task_id = ${rootId}
        AND s.workspace_id = ${workspaceId}
        AND s.status = 'active'
    ),
    down(task_id, own) AS (
      SELECT task_id, own FROM roots
      UNION
      SELECT r.target_task_id, down.own
      FROM task_relation r
      JOIN down ON r.source_task_id = down.task_id
      WHERE r.relation_type = 'subtask'
    ),
    near AS (
      SELECT task_id, bool_or(own) AS own FROM down GROUP BY task_id
    )
    SELECT p.slug, t.number, t.title, m.permanence_params AS params
    FROM near
    JOIN card_meta m ON m.task_id = near.task_id AND m.permanence = 'accepted'
    JOIN task t ON t.id = near.task_id
    JOIN project p ON p.id = t.project_id
    WHERE t.id <> ${taskId}
      AND p.workspace_id = ${workspaceId}
      AND p.archived_at IS NULL
      AND t.status <> 'archived'
      AND ${projectAccessCondition(userId, sql`p.id`)}
    ORDER BY near.own DESC, m.permanence_params ->> 'reviewAt', t.id
    LIMIT ${CONTEXT_LIMITS.knownIssues + 1}
  `);
  return result.rows;
}
