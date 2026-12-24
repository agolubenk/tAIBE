import { sql } from "drizzle-orm";
import db from "../../database";
import { projectAccessCondition } from "../../project-access/project-access-condition";

// How many cards a forest memory summary looks at, newest activity first, and
// how many branches the walk goes: the same depth limit as a tree read.
export const SUMMARY_SCOPE_CARDS = 20;
const DEPTH_MAX = 20;

export type ScopeCard = {
  taskId: string;
  number: number | null;
  title: string;
};

type ScopeRow = {
  id: string;
  number: number | null;
  title: string;
};

const SCOPE_TAIL = sql`
  SELECT DISTINCT t.id, t.number, t.title, t.updated_at
  FROM scope s
  JOIN task t ON t.id = s.task_id
  JOIN project p ON p.id = t.project_id`;

function toScopeCards(rows: ScopeRow[]) {
  const cards = rows.slice(0, SUMMARY_SCOPE_CARDS).map((row) => ({
    taskId: row.id,
    number: row.number === null ? null : Number(row.number),
    title: row.title,
  }));
  return { cards, truncated: rows.length > SUMMARY_SCOPE_CARDS };
}

// A tree (root card) and all its subtasks at any depth, in projects the caller
// can see, newest activity first. One row past the cap says the walk was cut.
export async function loadTreeScopeCards(
  workspaceId: string,
  userId: string,
  rootId: string,
) {
  const result = await db.execute<ScopeRow>(sql`
    WITH RECURSIVE scope(task_id, depth) AS (
      SELECT id, 0 FROM task WHERE id = ${rootId}
      UNION
      SELECT r.target_task_id, scope.depth + 1
      FROM task_relation r
      JOIN scope ON r.source_task_id = scope.task_id
      WHERE r.relation_type = 'subtask' AND scope.depth < ${DEPTH_MAX}
    )
    ${SCOPE_TAIL}
    WHERE p.workspace_id = ${workspaceId}
      AND ${projectAccessCondition(userId, sql`p.id`)}
    ORDER BY t.updated_at DESC
    LIMIT ${SUMMARY_SCOPE_CARDS + 1}
  `);
  return toScopeCards([...result.rows]);
}

// A sector's trees (sector_tree holds their roots) and every card of those
// trees, in projects the caller can see, newest activity first. null when the
// sector is not an active sector of this workspace.
export async function loadSectorScopeCards(
  workspaceId: string,
  userId: string,
  sectorId: string,
) {
  const [sector] = (
    await db.execute<{ id: string }>(sql`
      SELECT id FROM sector
      WHERE id = ${sectorId} AND workspace_id = ${workspaceId} AND status = 'active'
      LIMIT 1
    `)
  ).rows;
  if (!sector) return null;
  const result = await db.execute<ScopeRow>(sql`
    WITH RECURSIVE scope(task_id, depth) AS (
      SELECT st.task_id, 0 FROM sector_tree st WHERE st.sector_id = ${sectorId}
      UNION
      SELECT r.target_task_id, scope.depth + 1
      FROM task_relation r
      JOIN scope ON r.source_task_id = scope.task_id
      WHERE r.relation_type = 'subtask' AND scope.depth < ${DEPTH_MAX}
    )
    ${SCOPE_TAIL}
    WHERE p.workspace_id = ${workspaceId}
      AND ${projectAccessCondition(userId, sql`p.id`)}
    ORDER BY t.updated_at DESC
    LIMIT ${SUMMARY_SCOPE_CARDS + 1}
  `);
  return toScopeCards([...result.rows]);
}
