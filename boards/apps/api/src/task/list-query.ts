import {
  and,
  asc,
  desc,
  eq,
  gte,
  lte,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { cardMetaTable } from "../database/forest-schema";
import { taskTable } from "../database/schema";
import {
  PERMANENCE,
  type Permanence,
} from "../forest/permanence/permanence-params";

// TB-45 rule 4: none — cards without a category, any — with one.
export const PERMANENCE_FILTERS = ["none", "any", ...PERMANENCE] as const;
export type PermanenceFilter = (typeof PERMANENCE_FILTERS)[number];

export type GetTasksOptions = {
  publicOnly?: boolean;
  assigneeId?: string;
  dueAfter?: string;
  dueBefore?: string;
  limit?: number;
  page?: number;
  relatedPage?: number;
  priority?: string;
  permanence?: PermanenceFilter;
  fingerprint?: string;
  sortBy?:
    | "createdAt"
    | "priority"
    | "dueDate"
    | "position"
    | "title"
    | "number";
  sortOrder?: "asc" | "desc";
  status?: string;
};

// The category of the card, null without one: one lookup by the card_meta key.
export const taskPermanence = sql<Permanence | null>`(select ${cardMetaTable.permanence} from ${cardMetaTable} where ${cardMetaTable.taskId} = ${taskTable.id})`;

function permanenceCondition(filter: PermanenceFilter): SQL {
  const withCategory = (category: SQL) =>
    sql`exists (select 1 from ${cardMetaTable} where ${cardMetaTable.taskId} = ${taskTable.id} and ${category})`;
  if (filter === "none") {
    return sql`not ${withCategory(sql`${cardMetaTable.permanence} is not null`)}`;
  }
  if (filter === "any") {
    return withCategory(sql`${cardMetaTable.permanence} is not null`);
  }
  return withCategory(sql`${cardMetaTable.permanence} = ${filter}`);
}

export function listConditions(projectId: string, options: GetTasksOptions) {
  const conditions: SQL[] = [eq(taskTable.projectId, projectId)];
  if (options.status) {
    conditions.push(eq(taskTable.status, options.status));
  }
  if (options.priority) {
    conditions.push(eq(taskTable.priority, options.priority));
  }
  if (options.assigneeId) {
    conditions.push(eq(taskTable.userId, options.assigneeId));
  }
  if (options.dueBefore) {
    conditions.push(lte(taskTable.dueDate, new Date(options.dueBefore)));
  }
  if (options.dueAfter) {
    conditions.push(gte(taskTable.dueDate, new Date(options.dueAfter)));
  }
  if (options.permanence) {
    conditions.push(permanenceCondition(options.permanence));
  }
  if (options.fingerprint) {
    // TB-170: the cards of one finding, the closed ones too (regressions).
    conditions.push(
      sql`exists (select 1 from ${cardMetaTable} where ${cardMetaTable.taskId} = ${taskTable.id} and ${cardMetaTable.fingerprint} = ${options.fingerprint})`,
    );
  }
  return and(...conditions);
}

const priorityCaseExpr = sql<number>`CASE
  WHEN ${taskTable.priority} = 'urgent' THEN 4
  WHEN ${taskTable.priority} = 'high' THEN 3
  WHEN ${taskTable.priority} = 'medium' THEN 2
  WHEN ${taskTable.priority} = 'low' THEN 1
  ELSE 0
END`;

export function sortValue(sortBy: GetTasksOptions["sortBy"]): SQLWrapper {
  switch (sortBy) {
    case "createdAt":
      return taskTable.createdAt;
    case "priority":
      return priorityCaseExpr;
    case "dueDate":
      return taskTable.dueDate;
    case "title":
      return taskTable.title;
    case "number":
      return taskTable.number;
    default:
      return taskTable.position;
  }
}

export function buildOrderBy(
  sortBy: GetTasksOptions["sortBy"],
  sortOrder: GetTasksOptions["sortOrder"],
): SQL {
  return (sortOrder === "desc" ? desc : asc)(sortValue(sortBy));
}

export function boardRevision(
  publicOnly: boolean | undefined,
  fields: SQLWrapper[],
): SQL<string> {
  return publicOnly
    ? sql<string>`coalesce(sum(hashtextextended(jsonb_build_array(${sql.join(fields, sql`, `)})::text, 0)::numeric), 0)::text`
    : sql<string>`'0'`;
}
