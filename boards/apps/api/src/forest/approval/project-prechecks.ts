import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import db from "../../database";
import {
  taskTable,
  userTable,
  workspaceUserTable,
} from "../../database/schema";
import {
  findProjectKeyConflict,
  isSameProjectKey,
} from "../../project/project-key";

type ProjectFacts = {
  id: string;
  name: string;
  slug: string;
  workspaceId: string;
};

function cardLabel(slug: string, number: number | null, title: string) {
  return `${slug}-${number ?? "?"} «${title}»`;
}

function listed(items: string[], limit = 5) {
  const shown = items.slice(0, limit).join("; ");
  return items.length > limit
    ? `${shown}; и ещё ${items.length - limit}`
    : shown;
}

// TB-327: the owner sees what the move will refuse or change before «да».
// The same checks run again in moveProject on «да».
export async function projectMoveChecks(
  project: ProjectFacts,
  targetWorkspaceId: string,
): Promise<string[]> {
  const lines: string[] = [];
  const conflict = await findProjectKeyConflict(
    db,
    targetWorkspaceId,
    project.slug,
    { excludeProjectId: project.id },
  );
  lines.push(
    conflict
      ? `Ключ «${project.slug}» в целевом пространстве занят («${conflict.name}»): перенос откажется, сначала нужна смена ключа.`
      : `Ключ «${project.slug}» в целевом пространстве свободен.`,
  );

  const linked = await db.execute(sql`
    SELECT DISTINCT
      other.slug AS slug,
      task.number AS number,
      task.title AS title
    FROM task_relation relation
    JOIN task source ON source.id = relation.source_task_id
    JOIN task target ON target.id = relation.target_task_id
    JOIN task other_task ON other_task.id =
      CASE WHEN source.project_id = ${project.id} THEN target.id ELSE source.id END
    JOIN project other ON other.id = other_task.project_id
    JOIN task ON task.id = other_task.id
    WHERE (source.project_id = ${project.id} AND target.project_id <> ${project.id})
       OR (target.project_id = ${project.id} AND source.project_id <> ${project.id})
    ORDER BY 1, 2, 3
  `);
  const linkedCards = (
    linked.rows as { slug: string; number: number | null; title: string }[]
  ).map((row) => cardLabel(row.slug, row.number, row.title));
  lines.push(
    linkedCards.length > 0
      ? `Связи с карточками других проектов (перенос откажется): ${listed(linkedCards)}.`
      : "Связи с карточками других проектов: нет.",
  );

  const assignees = await db
    .select({
      userId: userTable.id,
      name: userTable.name,
      cards: sql<number>`count(*)::int`,
    })
    .from(taskTable)
    .innerJoin(userTable, eq(taskTable.userId, userTable.id))
    .where(
      and(eq(taskTable.projectId, project.id), isNotNull(taskTable.userId)),
    )
    .groupBy(userTable.id, userTable.name)
    .orderBy(userTable.name);
  const targetMembers = assignees.length
    ? await db
        .select({ userId: workspaceUserTable.userId })
        .from(workspaceUserTable)
        .where(
          and(
            eq(workspaceUserTable.workspaceId, targetWorkspaceId),
            inArray(
              workspaceUserTable.userId,
              assignees.map((row) => row.userId),
            ),
          ),
        )
    : [];
  const memberIds = new Set(targetMembers.map((row) => row.userId));
  const lacking = assignees
    .filter((row) => !memberIds.has(row.userId))
    .map((row) => `${row.name} (${row.cards})`);
  lines.push(
    lacking.length > 0
      ? `Исполнители без доступа в целевом пространстве (снимутся с карточек): ${listed(lacking)}.`
      : "Исполнители без доступа в целевом пространстве: нет.",
  );

  const links = await db.execute(sql`
    SELECT link.url, link.title
    FROM external_link link
    JOIN task ON task.id = link.task_id
    WHERE task.project_id = ${project.id}
      AND link.integration_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM integration
        WHERE integration.id = link.integration_id
          AND integration.project_id = ${project.id}
      )
    ORDER BY link.url
    LIMIT 21
  `);
  const removed = (links.rows as { url: string; title: string | null }[]).map(
    (row) => row.title ?? row.url,
  );
  lines.push(
    removed.length > 0
      ? `Внешние ссылки, которые перенос удалит (${removed.length}${removed.length > 20 ? "+" : ""}): ${listed(removed)}.`
      : "Внешние ссылки, которые перенос удалит: нет.",
  );
  return lines;
}

export async function projectKeyChecks(
  project: ProjectFacts,
  newKey: string,
): Promise<string[]> {
  const lines: string[] = [];
  if (isSameProjectKey(newKey, project.slug)) {
    lines.push(`Ключ «${newKey}» совпадает с текущим «${project.slug}».`);
  }
  const conflict = await findProjectKeyConflict(
    db,
    project.workspaceId,
    newKey,
    { excludeProjectId: project.id },
  );
  lines.push(
    conflict
      ? `Ключ «${newKey}» уже занят проектом «${conflict.name}»: смена откажется.`
      : `Ключ «${newKey}» свободен.`,
  );
  return lines;
}
