import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import db from "../../database";
import { agentJournalTable, cardMetaTable } from "../../database/forest-schema";
import {
  columnTable,
  projectTable,
  taskRelationTable,
  taskTable,
} from "../../database/schema";
import { projectAccessCondition } from "../../project-access/project-access-condition";
import { EPISODE_ACTION } from "../permanence/episode-action";
import { type FireReason, fireDueAt, reasonOfRank } from "./fire-reason";
import { pageSize } from "./page-cursor";

// Severity is free text from Notion and agents («High», «major», «Критичная»),
// so a hot bug is recognised by the start of the word. Cyrillic capitals are
// spelled out: a database with the C locale folds case for ASCII only.
const HOT_SEVERITY = "^(crit|block|high|major|p0|p1|[кК]рит|[бБ]лок|[вВ]ысок)";

const rootMeta = alias(cardMetaTable, "root_meta");

// The subtask link from a periodic root to the card.
function periodicRootLink() {
  return and(
    eq(taskRelationTable.relationType, "subtask"),
    eq(rootMeta.permanence, "periodic"),
  );
}

// An open episode of a periodic card past its due date (TB-45 rule 8). The
// journal entry tells an episode from a subtask a person added to the root.
function overdueEpisode(now: Date) {
  return sql`(${lt(taskTable.dueDate, now)} and ${exists(
    db
      .select({ one: sql`1` })
      .from(taskRelationTable)
      .innerJoin(rootMeta, eq(rootMeta.taskId, taskRelationTable.sourceTaskId))
      .where(
        and(
          eq(taskRelationTable.targetTaskId, taskTable.id),
          periodicRootLink(),
        ),
      ),
  )} and ${exists(
    db
      .select({ one: sql`1` })
      .from(agentJournalTable)
      .where(
        and(
          eq(agentJournalTable.targetType, "task"),
          eq(agentJournalTable.targetId, taskTable.id),
          eq(agentJournalTable.action, EPISODE_ACTION),
        ),
      ),
  )})`;
}

// An accepted card whose review date has come (rule 8). The date is an ISO
// day (permanence-params.ts), so the text comparison orders it. The shape
// check keeps a row edited past the schema ('') out; no cast, so a bad date
// cannot fail the whole list.
const reviewAtText = sql`(${cardMetaTable.permanenceParams} ->> 'reviewAt')`;

function reviewDue(today: string) {
  return sql`(${cardMetaTable.permanence} = 'accepted' and ${reviewAtText} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' and ${reviewAtText} <= ${today})`;
}

// The periodic root of each overdue episode on the page: the link the answer
// shows next to the episode. The scheduler gives an episode one root. A
// person can move the episode to another project, so the root is checked on
// its own: a root the reader may not open, or of another workspace, is null.
async function episodeRoots(
  episodeIds: string[],
  workspaceId: string,
  userId: string,
) {
  const roots = new Map<string, CardRef>();
  if (episodeIds.length === 0) return roots;
  const rows = await db
    .select({
      episodeId: taskRelationTable.targetTaskId,
      taskId: taskTable.id,
      number: taskTable.number,
      title: taskTable.title,
      projectId: taskTable.projectId,
    })
    .from(taskRelationTable)
    .innerJoin(rootMeta, eq(rootMeta.taskId, taskRelationTable.sourceTaskId))
    .innerJoin(taskTable, eq(taskTable.id, taskRelationTable.sourceTaskId))
    .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
    .where(
      and(
        inArray(taskRelationTable.targetTaskId, episodeIds),
        periodicRootLink(),
        eq(projectTable.workspaceId, workspaceId),
        projectAccessCondition(userId, projectTable.id),
      ),
    )
    .orderBy(asc(taskRelationTable.createdAt));
  for (const { episodeId, ...root } of rows) {
    if (!roots.has(episodeId)) roots.set(episodeId, root);
  }
  return roots;
}

type CardRef = {
  taskId: string;
  number: number | null;
  title: string;
  projectId: string;
};

// The card the frontend links to: the periodic root of an overdue episode, the
// accepted card itself for a review. Bugs and urgent cards have none.
function rootOf(
  reason: FireReason,
  item: CardRef,
  roots: Map<string, CardRef>,
): CardRef | null {
  if (reason === "episode_overdue") return roots.get(item.taskId) ?? null;
  if (reason === "review_due") {
    const { taskId, number, title, projectId } = item;
    return { taskId, number, title, projectId };
  }
  return null;
}

// What is on fire (R-090): open bugs, urgent cards, overdue episodes and
// accepted cards due for review that the reader may open. Hot bugs first, then
// urgent cards, overdue episodes, reviews, other bugs; inside each group the
// one burning longest first (created, or past its due date). `total` counts
// all of them. A card is listed once, under its first reason.
export async function listFires({
  workspaceId,
  userId,
  take,
  now = new Date(),
}: {
  workspaceId: string;
  userId: string;
  take?: number;
  now?: Date;
}) {
  const overdue = overdueEpisode(now);
  const review = reviewDue(now.toISOString().slice(0, 10));
  const rank = sql<number>`case
    when ${cardMetaTable.kind} = 'bug' and coalesce(${cardMetaTable.severity}, '') ~* ${HOT_SEVERITY} then 0
    when ${taskTable.priority} = 'urgent' then 1
    when ${overdue} then 2
    when ${review} then 3
    else 4 end`;
  // The fires with their rank, computed once per row. The window function
  // keeps PostgreSQL from folding this query into the outer one, so the order
  // below reads the rank column and does not run the EXISTS checks again.
  const fires = db
    .select({
      taskId: taskTable.id,
      number: taskTable.number,
      title: taskTable.title,
      status: taskTable.status,
      priority: taskTable.priority,
      kind: cardMetaTable.kind,
      severity: cardMetaTable.severity,
      projectId: sql<string>`${projectTable.id}`.as("project_id"),
      projectName: projectTable.name,
      createdAt: taskTable.createdAt,
      rank: rank.as("rank"),
      dueDate: taskTable.dueDate,
      reviewAt: sql<string | null>`${reviewAtText}`.as("review_at"),
      total: sql<number>`count(*) over ()`.as("total"),
    })
    .from(taskTable)
    .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
    .leftJoin(cardMetaTable, eq(cardMetaTable.taskId, taskTable.id))
    .leftJoin(
      columnTable,
      and(
        eq(columnTable.projectId, taskTable.projectId),
        eq(columnTable.slug, taskTable.status),
      ),
    )
    .where(
      and(
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.archivedAt),
        ne(taskTable.status, "archived"),
        or(isNull(columnTable.isFinal), eq(columnTable.isFinal, false)),
        or(
          eq(cardMetaTable.kind, "bug"),
          eq(taskTable.priority, "urgent"),
          overdue,
          review,
        ),
        projectAccessCondition(userId, projectTable.id),
      ),
    )
    .as("fires");
  const since = sql`case ${fires.rank}
    when 2 then ${fires.dueDate}
    when 3 then null
    else ${fires.createdAt} end`;
  const reviewSince = sql`case ${fires.rank} when 3 then ${fires.reviewAt} end`;
  const rows = await db
    .select({
      taskId: fires.taskId,
      number: fires.number,
      title: fires.title,
      status: fires.status,
      priority: fires.priority,
      kind: fires.kind,
      severity: fires.severity,
      projectId: fires.projectId,
      projectName: fires.projectName,
      createdAt: fires.createdAt,
      rank: sql<number>`${fires.rank}`.mapWith(Number),
      dueDate: fires.dueDate,
      reviewAt: fires.reviewAt,
      total: sql<number>`${fires.total}`.mapWith(Number),
    })
    .from(fires)
    .orderBy(asc(fires.rank), asc(since), asc(reviewSince), desc(fires.taskId))
    .limit(pageSize(take, 10));

  const roots = await episodeRoots(
    rows.filter((row) => row.rank === 2).map((row) => row.taskId),
    workspaceId,
    userId,
  );
  return {
    total: rows[0]?.total ?? 0,
    items: rows.map(({ total: _total, rank, dueDate, reviewAt, ...item }) => {
      const reason = reasonOfRank(rank);
      return {
        ...item,
        hot: rank === 0,
        reason,
        dueAt: fireDueAt(reason, dueDate, reviewAt),
        root: rootOf(reason, item, roots),
      };
    }),
  };
}
