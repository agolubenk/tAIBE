import { sql } from "drizzle-orm";
import db from "../../database";
import { taskTable } from "../../database/schema";
import { ForestError } from "../forest-error";
import { getWipStatus, workspaceOfProject } from "./wip-store";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Lock the workspace row so two sessions that both see «4 of 5» cannot take
// the last slot: the count and the status write share one transaction.
export async function lockWorkspace(workspaceId: string, tx: Tx) {
  await tx.execute(
    sql`select id from workspace where id = ${workspaceId} for update`,
  );
}

function cardLabel(card: { id: string; number: number | null }) {
  return card.number === null ? card.id : `#${card.number}`;
}

export async function assertWipRoom(workspaceId: string, tx: Tx) {
  const status = await getWipStatus(workspaceId, tx);
  if (status.allowed) return status;
  const first = status.queue[0];
  const next = first
    ? `first in order: ${cardLabel(first)} (${first.id})`
    : "no card in progress";
  throw new ForestError(
    "wip_limit",
    `in progress ${status.count} of ${status.limit} (mode ${status.mode}); ${next}`,
  );
}

// A lease on a card outside «в работе» waits until the product has a free
// slot. Extending a lease or a card already in progress is never refused.
export async function assertCanTakeForLease(
  taskId: string,
  tx: Tx,
  extendsLease: boolean,
) {
  if (extendsLease) return;
  const [task] = await tx
    .select({
      status: taskTable.status,
      workspaceId: sql<string>`(select workspace_id from project where project.id = ${taskTable.projectId})`,
    })
    .from(taskTable)
    .where(sql`${taskTable.id} = ${taskId}`)
    .limit(1);
  if (!task) return;
  if (task.status === "in-progress") return;
  await lockWorkspace(task.workspaceId, tx);
  await assertWipRoom(task.workspaceId, tx);
}

// Batch paths (drag-and-drop, bulk status, full card update): entering cards
// are counted together against the same limit under the workspace lock.
export async function assertWipEnteringCount(
  tx: Tx,
  projectId: string,
  entering: number,
) {
  if (entering <= 0) return;
  const workspaceId = await workspaceOfProject(projectId, tx);
  if (!workspaceId) return;
  await assertWipEnteringCountForWorkspace(tx, workspaceId, entering);
}

export async function assertWipEnteringCountForWorkspace(
  tx: Tx,
  workspaceId: string,
  entering: number,
) {
  if (entering <= 0) return;
  await lockWorkspace(workspaceId, tx);
  const status = await getWipStatus(workspaceId, tx);
  if (status.count + entering <= status.limit) return;
  const first = status.queue[0];
  const next = first
    ? `first in order: #${first.number ?? first.id} (${first.id})`
    : "no card in progress";
  throw new ForestError(
    "wip_limit",
    `entering ${entering} card(s) into «в работе» would exceed the limit (${status.count} of ${status.limit}, mode ${status.mode}); ${next}`,
  );
}
