import { sql } from "drizzle-orm";
import db from "../../database";
import { projectAccessCondition } from "../../project-access/project-access-condition";
import { chainToRoot } from "../tree/card-place";
import { CONTEXT_LIMITS } from "./context-sections";
import type { KnownIssueRow } from "./known-issues";

// The depth of the walk up from an accepted card, as in chainToRoot.
const DEPTH_MAX = 20;

// Accepted cards (R-104) in the card's tree and in the other trees of the
// active sectors that hold it (TB-45 rule 9): own tree first, then the
// sooner review. Cards of other trees are not added: every pack carries the
// section, and an accepted problem of another tree does not help the agent.
// The card itself is left out; cards the caller may not open are left out.
// The walk starts at the accepted cards of the workspace (a few) and goes up
// their subtask links to a root of the set, so its cost does not grow with
// the size of the trees and sectors.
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
    up(card_id, task_id, depth) AS (
      SELECT m.task_id, m.task_id, 0
      FROM card_meta m
      WHERE m.workspace_id = ${workspaceId}
        AND m.permanence = 'accepted'
        AND m.task_id <> ${taskId}
      UNION
      SELECT up.card_id, r.source_task_id, up.depth + 1
      FROM up
      JOIN task_relation r
        ON r.target_task_id = up.task_id AND r.relation_type = 'subtask'
      WHERE up.depth < ${DEPTH_MAX}
    ),
    near AS (
      SELECT up.card_id AS task_id, bool_or(roots.own) AS own
      FROM up JOIN roots ON roots.task_id = up.task_id
      GROUP BY up.card_id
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
