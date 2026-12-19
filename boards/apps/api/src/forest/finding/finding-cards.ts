import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { cardMetaTable } from "../../database/forest-schema";
import {
  activityTable,
  columnTable,
  projectTable,
  taskTable,
} from "../../database/schema";
import type { Tx } from "../tx";
import type { FindingCard } from "./decide-finding";

// Comments and cards of findings carry this name.
export const FINDING_SOURCE = "findings";

// More cards of one fingerprint than this means a loop somewhere; the newest
// ones decide.
const CARDS_LIMIT = 20;

// Two calls with one fingerprint wait for each other until commit, so two
// runs at once give one card (the index is not unique: a regression is a new
// card). The key is the workspace and the fingerprint.
export async function lockFingerprint(
  tx: Tx,
  workspaceId: string,
  fingerprint: string,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`finding:${workspaceId}:${fingerprint}`}, 0))`,
  );
}

// A card is closed in a final column or archived.
export async function fingerprintCards(
  tx: Tx,
  workspaceId: string,
  fingerprint: string,
): Promise<(FindingCard & { projectId: string })[]> {
  const rows = await tx
    .select({
      id: taskTable.id,
      projectId: taskTable.projectId,
      status: taskTable.status,
      isFinal: columnTable.isFinal,
    })
    .from(cardMetaTable)
    .innerJoin(taskTable, eq(taskTable.id, cardMetaTable.taskId))
    .leftJoin(columnTable, eq(columnTable.id, taskTable.columnId))
    .where(
      and(
        eq(cardMetaTable.workspaceId, workspaceId),
        eq(cardMetaTable.fingerprint, fingerprint),
      ),
    )
    .orderBy(desc(taskTable.createdAt), desc(taskTable.id))
    .limit(CARDS_LIMIT);
  return rows.map((row) => ({
    id: row.id,
    projectId: row.projectId,
    closed: row.isFinal === true || row.status === "archived",
  }));
}

export const runLine = (runUrl: string) => `Прогон: ${runUrl}`;
export const repeatText = (runUrl: string | undefined) =>
  runUrl ? `Повтор находки: ${runUrl}` : "Повтор находки";

// The open card has this run when the run made it (its description names
// the run) or already commented on it.
export async function cardHasRun(
  tx: Tx,
  taskId: string,
  runUrl: string | undefined,
) {
  if (runUrl) {
    const [card] = await tx
      .select({ description: taskTable.description })
      .from(taskTable)
      .where(eq(taskTable.id, taskId))
      .limit(1);
    const lines = card?.description?.split("\n") ?? [];
    if (lines.includes(runLine(runUrl))) return true;
  }
  const [row] = await tx
    .select({ id: activityTable.id })
    .from(activityTable)
    .where(
      and(
        eq(activityTable.taskId, taskId),
        eq(activityTable.type, "comment"),
        eq(activityTable.externalSource, FINDING_SOURCE),
        eq(activityTable.content, repeatText(runUrl)),
      ),
    )
    .limit(1);
  return row !== undefined;
}

// The project of a new card: in the workspace and not archived.
export async function assertFindingProject(
  tx: Tx,
  workspaceId: string,
  projectId: string,
) {
  const [project] = await tx
    .select({ id: projectTable.id })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, projectId),
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.archivedAt),
      ),
    )
    .limit(1);
  if (!project) {
    throw new HTTPException(404, { message: "Project not found" });
  }
}
