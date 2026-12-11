import { and, asc, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import db from "../../database";
import { cardMetaTable, guardRunTable } from "../../database/forest-schema";
import { projectTable, taskTable } from "../../database/schema";
import { projectAccessCondition } from "../../project-access/project-access-condition";
import { PERMANENCE, type Permanence } from "../permanence/permanence-params";

// TB-45 rule 5: the tab shows at most this many cards, the urgent ones first.
export const PERMANENT_MAX = 200;
// A green streak is counted up to this many runs; the tab shows «100+».
export const GREEN_STREAK_MAX = 100;
export const URGENCIES = ["red", "overdue", "review"] as const;
export type Urgency = (typeof URGENCIES)[number];

// dueAt passed z.iso.datetime() (UTC, Z), so the cast cannot fail; the
// pattern keeps a row written around the check from failing the whole read.
const ISO_UTC = "^\\d{4}-\\d{2}-\\d{2}T[0-9:.]+Z$";

export async function listPermanent({
  workspaceId,
  userId,
  now = new Date(),
}: {
  workspaceId: string;
  userId: string;
  now?: Date;
}) {
  const lastRun = db
    .select({
      status: guardRunTable.status,
      ranAt: guardRunTable.ranAt,
      runUrl: guardRunTable.runUrl,
      bugTaskId: guardRunTable.bugTaskId,
    })
    .from(guardRunTable)
    .where(eq(guardRunTable.taskId, taskTable.id))
    .orderBy(
      desc(guardRunTable.runCreatedAt),
      desc(guardRunTable.attempt),
      desc(guardRunTable.runId),
      // run_id is 0 off CI: two runs created at once still have one order.
      desc(guardRunTable.ranAt),
      desc(guardRunTable.id),
    )
    .limit(1)
    .as("permanent_last_run");
  // Greens since the newest red, in the order the runs were written (rule 7).
  const greenStreak = sql<
    number | null
  >`case when ${cardMetaTable.permanence} = 'check' then (
    select coalesce(min(r.rn) filter (where r.status = 'red') - 1, count(*))::int
    from (
      select ${guardRunTable.status} as status,
        row_number() over (order by ${guardRunTable.runCreatedAt} desc, ${guardRunTable.attempt} desc, ${guardRunTable.runId} desc, ${guardRunTable.ranAt} desc, ${guardRunTable.id} desc) as rn
      from ${guardRunTable}
      where ${guardRunTable.taskId} = ${taskTable.id}
      order by rn
      limit ${GREEN_STREAK_MAX}
    ) r
  ) end`;
  const nowUtc = now.toISOString();
  const params = cardMetaTable.permanenceParams;
  const urgency = sql<Urgency | null>`case
    when ${cardMetaTable.permanence} = 'check' and ${lastRun.status} = 'red' then 'red'
    when ${cardMetaTable.permanence} = 'periodic' and ${cardMetaTable.nextDueAt} <= ${nowUtc}::timestamp then 'overdue'
    when ${cardMetaTable.permanence} = 'focus' and (case when ${params}->>'dueAt' ~ ${ISO_UTC} then (${params}->>'dueAt')::timestamptz <= ${nowUtc}::timestamptz else false end) then 'overdue'
    when ${cardMetaTable.permanence} = 'accepted' and ${params}->>'reviewAt' <= ${nowUtc.slice(0, 10)} then 'review'
  end`;
  const rank = sql`case ${urgency} when 'red' then 0 when 'overdue' then 1 when 'review' then 2 else 3 end`;

  const rows = await db
    .select({
      taskId: taskTable.id,
      number: taskTable.number,
      title: taskTable.title,
      status: taskTable.status,
      priority: taskTable.priority,
      projectId: projectTable.id,
      projectName: projectTable.name,
      permanence: sql<Permanence>`${cardMetaTable.permanence}`,
      permanenceParams: cardMetaTable.permanenceParams,
      nextDueAt: cardMetaTable.nextDueAt,
      urgency,
      lastRunStatus: lastRun.status,
      lastRunAt: lastRun.ranAt,
      lastRunUrl: lastRun.runUrl,
      lastRunBugTaskId: lastRun.bugTaskId,
      greenStreak,
      total: sql<number>`count(*) over ()`.mapWith(Number),
    })
    .from(cardMetaTable)
    .innerJoin(taskTable, eq(taskTable.id, cardMetaTable.taskId))
    .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
    .leftJoinLateral(lastRun, sql`true`)
    .where(
      and(
        isNotNull(cardMetaTable.permanence),
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.archivedAt),
        projectAccessCondition(userId, projectTable.id),
      ),
    )
    .orderBy(asc(rank), asc(taskTable.createdAt), asc(taskTable.id))
    .limit(PERMANENT_MAX);

  const lanes = Object.fromEntries(
    PERMANENCE.map((category) => [category, [] as PermanentCard[]]),
  ) as Record<Permanence, PermanentCard[]>;
  for (const row of rows) {
    const {
      total: _total,
      lastRunStatus,
      lastRunAt,
      lastRunUrl,
      lastRunBugTaskId,
      greenStreak: streak,
      ...card
    } = row;
    lanes[card.permanence]?.push({
      ...card,
      greenStreak: streak === null ? null : Number(streak),
      lastRun:
        lastRunStatus && lastRunAt && lastRunUrl
          ? {
              status: lastRunStatus,
              ranAt: lastRunAt,
              runUrl: lastRunUrl,
              bugTaskId: lastRunBugTaskId,
            }
          : null,
    });
  }
  return { total: rows[0]?.total ?? 0, lanes };
}

export type PermanentCard = {
  taskId: string;
  number: number | null;
  title: string;
  status: string;
  priority: string | null;
  projectId: string;
  projectName: string;
  permanence: Permanence;
  permanenceParams: Record<string, unknown> | null;
  nextDueAt: Date | null;
  urgency: Urgency | null;
  greenStreak: number | null;
  lastRun: {
    status: "green" | "red";
    ranAt: Date;
    runUrl: string;
    bugTaskId: string | null;
  } | null;
};
