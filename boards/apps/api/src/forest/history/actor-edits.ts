import {
  and,
  desc,
  eq,
  gte,
  inArray,
  like,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import db from "../../database";
import { cardHistoryTable } from "../../database/forest-schema";
import { projectTable, taskTable } from "../../database/schema";
import { z } from "../../openapi";
import { escapeLikePattern } from "../../search/like-pattern";
import { ForestError } from "../forest-error";
import type { ActorEdit, CardState } from "./plan-edits";
import { defaultFields } from "./restore-meta";

// R-023 S43-1 (TB-43): the edits of one actor in one workspace and period.

// More rows than this and the plan asks for a shorter period (413).
export const LOAD_MAX = 2000;

export type ActorKind = "agent" | "key" | "bearer";

// One key or one agent: `base` is the actor id without the session label.
export type ActorRef = { kind: ActorKind; id: string; base: string };

// The actor ids forest/actor.ts writes: agent:<userId>, key:<apiKeyId>[:label],
// bearer:<userId>[:label]. A label never changes whose credential it is, so
// any form names the whole key (spec rule 1, acceptance 6).
const ACTOR_ID = /^(agent|key|bearer):([^:\s]+)(:.+)?$/;

export function parseActor(actor: string): ActorRef | null {
  const match = ACTOR_ID.exec(actor);
  if (!match) return null;
  const [, kind, id, label] = match;
  if (!kind || !id) return null;
  // An agent user is one session already; its id has no label.
  if (kind === "agent" && label) return null;
  return { kind: kind as ActorKind, id, base: `${kind}:${id}` };
}

// The exact id or the id with a session label. The prefix is escaped: a `_`
// or `%` in an id must not match another key.
export function actorMatches(column: AnyPgColumn, ref: ActorRef): SQL {
  if (ref.kind === "agent") return eq(column, ref.base);
  return or(
    eq(column, ref.base),
    like(column, `${escapeLikePattern(ref.base)}:%`),
  ) as SQL;
}

export type Period = { since: Date; until: Date | null };

export function inPeriod(column: AnyPgColumn, period: Period): SQL {
  return and(
    gte(column, period.since),
    period.until ? lte(column, period.until) : undefined,
  ) as SQL;
}

const historyColumns = {
  id: cardHistoryTable.id,
  taskId: cardHistoryTable.taskId,
  kind: cardHistoryTable.kind,
  actorId: cardHistoryTable.actorId,
  revision: cardHistoryTable.revision,
  changes: cardHistoryTable.changes,
  createdAt: cardHistoryTable.createdAt,
};

// The actor's edits on the cards of the workspace, grouped by card in task id
// order, newest first in a card.
export async function loadActorEdits(
  workspaceId: string,
  ref: ActorRef,
  period: Period,
): Promise<Map<string, ActorEdit[]>> {
  const rows = await db
    .select(historyColumns)
    .from(cardHistoryTable)
    .innerJoin(taskTable, eq(taskTable.id, cardHistoryTable.taskId))
    .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
    .where(
      and(
        eq(projectTable.workspaceId, workspaceId),
        actorMatches(cardHistoryTable.actorId, ref),
        inPeriod(cardHistoryTable.createdAt, period),
      ),
    )
    .orderBy(
      cardHistoryTable.taskId,
      desc(cardHistoryTable.createdAt),
      desc(cardHistoryTable.id),
    )
    .limit(LOAD_MAX + 1);
  if (rows.length > LOAD_MAX) {
    throw new ForestError(
      "too_large",
      `more than ${LOAD_MAX} edits in the period; choose a shorter one`,
    );
  }
  const byTask = new Map<string, ActorEdit[]>();
  for (const row of rows) {
    const edits = byTask.get(row.taskId) ?? [];
    edits.push({ ...row, actorId: row.actorId ?? ref.base });
    byTask.set(row.taskId, edits);
  }
  return byTask;
}

// Rule 8: the actor's edits in other workspaces stay; the plan shows how many.
export async function countEditsElsewhere(
  workspaceId: string,
  ref: ActorRef,
  period: Period,
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(cardHistoryTable)
    .innerJoin(taskTable, eq(taskTable.id, cardHistoryTable.taskId))
    .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
    .where(
      and(
        ne(projectTable.workspaceId, workspaceId),
        actorMatches(cardHistoryTable.actorId, ref),
        inPeriod(cardHistoryTable.createdAt, period),
      ),
    );
  return row?.count ?? 0;
}

const stateRow = z.object({
  id: z.string(),
  task: z.record(z.string(), z.unknown()),
  meta: z.record(z.string(), z.unknown()).nullable(),
});

// The current fields of many cards in one query, by the SQL functions the
// history triggers use (history-fields.ts).
export async function loadCardStates(
  taskIds: readonly string[],
): Promise<Map<string, CardState>> {
  const states = new Map<string, CardState>();
  if (taskIds.length === 0) return states;
  const result = await db.execute(sql`
    select t.id,
      t_boards_task_fields(t) as task,
      (select t_boards_card_meta_fields(m) from card_meta m where m.task_id = t.id) as meta
    from task t
    where ${inArray(sql`t.id`, [...taskIds])}`);
  for (const raw of result.rows) {
    const row = stateRow.parse(raw);
    states.set(row.id, {
      task: row.task,
      meta: row.meta ?? defaultFields(row.id),
    });
  }
  return states;
}
