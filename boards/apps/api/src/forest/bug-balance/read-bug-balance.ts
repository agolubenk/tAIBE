import { and, eq, gte, isNull, ne, or, sql } from "drizzle-orm";
import db from "../../database";
import { cardMetaTable } from "../../database/forest-schema";
import {
  columnTable,
  projectTable,
  taskTable,
  workspaceTable,
} from "../../database/schema";
import { projectAccessCondition } from "../../project-access/project-access-condition";
import {
  type BugBalanceSettings,
  overLimits,
  parseMetadata,
  readBugBalance,
} from "./bug-balance-settings";

const WEEK_MS = 7 * 24 * 3600_000;

export type BugBalance = {
  settings: BugBalanceSettings;
  openBugs: number;
  newBugs: number;
  closedBugs: number;
  weeklyGrowth: number;
  over: { openBugs: boolean; weeklyGrowth: boolean };
};

export async function readWorkspaceBugBalance(
  workspaceId: string,
): Promise<BugBalanceSettings> {
  const [row] = await db
    .select({ metadata: workspaceTable.metadata })
    .from(workspaceTable)
    .where(eq(workspaceTable.id, workspaceId))
    .limit(1);
  return readBugBalance(parseMetadata(row?.metadata ?? null));
}

// The bug balance of a product (R-073, F-23-3): open bugs, and new and closed
// bugs over 7 days, counted over the projects the reader may open, the same
// cards the Pulse lists. A bug is a card with kind «bug»; it is closed when it
// is in a final column (completedAt — trigger task_completed_at). Archived
// cards are out of every count, as in the Pulse.
export async function readBugBalanceFor({
  workspaceId,
  userId,
  now = new Date(),
}: {
  workspaceId: string;
  userId: string;
  now?: Date;
}): Promise<BugBalance> {
  const since = new Date(now.getTime() - WEEK_MS);
  const open = or(isNull(columnTable.isFinal), eq(columnTable.isFinal, false));
  const [settings, [counts]] = await Promise.all([
    readWorkspaceBugBalance(workspaceId),
    db
      .select({
        openBugs: sql<number>`count(*) filter (where ${open})`.mapWith(Number),
        newBugs:
          sql<number>`count(*) filter (where ${gte(taskTable.createdAt, since)})`.mapWith(
            Number,
          ),
        closedBugs: sql<number>`count(*) filter (where ${and(
          eq(columnTable.isFinal, true),
          gte(taskTable.completedAt, since),
        )})`.mapWith(Number),
      })
      .from(taskTable)
      .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
      .innerJoin(cardMetaTable, eq(cardMetaTable.taskId, taskTable.id))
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
          eq(cardMetaTable.kind, "bug"),
          ne(taskTable.status, "archived"),
          projectAccessCondition(userId, projectTable.id),
        ),
      ),
  ]);
  const openBugs = counts?.openBugs ?? 0;
  const newBugs = counts?.newBugs ?? 0;
  const closedBugs = counts?.closedBugs ?? 0;
  const weeklyGrowth = newBugs - closedBugs;
  return {
    settings,
    openBugs,
    newBugs,
    closedBugs,
    weeklyGrowth,
    over: overLimits(settings, { openBugs, weeklyGrowth }),
  };
}
