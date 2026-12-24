import { and, eq } from "drizzle-orm";
import db from "../../database";
import { ownerApprovalTable } from "../../database/forest-schema";
import { taskTable } from "../../database/schema";
import { publishTaskMutation } from "../../task/controllers/task-mutation-effects";
import type { ApprovalRow } from "../approval/run-approval-action";
import { writeJournal } from "../journal";
import { ownerQueueActor } from "./queue-actor";
import type { QueueClient, QueueDoc, QueueEvent } from "./queue-client";
import { type OwnerQueueConfig } from "./queue-config";

const ROLLBACK_WORD = /вернуть/i;
const ACTIVE = "consumed";

// TB-314: the owner can take back priorities raised from a priorities item
// by answering «вернуть» under that item. The answer is the owner's only
// when the queue journal shows an owner console write.
export function rollbackRequested(
  check: QueueDoc | null,
  events: readonly QueueEvent[],
): boolean {
  const note = typeof check?.data.note === "string" ? check.data.note : "";
  const choice =
    typeof check?.data.choice === "string" ? check.data.choice : "";
  if (!ROLLBACK_WORD.test(note) && !ROLLBACK_WORD.test(choice)) return false;
  const setter = events.find(
    (event) =>
      event.actor.startsWith("console:") &&
      (ROLLBACK_WORD.test(
        typeof event.after?.note === "string" ? event.after.note : "",
      ) ||
        ROLLBACK_WORD.test(
          typeof event.after?.choice === "string" ? event.after.choice : "",
        )),
  );
  return Boolean(setter);
}

async function activeGrants() {
  const rows = await db
    .select()
    .from(ownerApprovalTable)
    .where(
      and(
        eq(ownerApprovalTable.decidedVia, "queue_priorities"),
        eq(ownerApprovalTable.queueSyncedStatus, ACTIVE),
      ),
    );
  const byItem = new Map<string, ApprovalRow[]>();
  for (const row of rows) {
    if (!row.queueItemId) continue;
    byItem.set(row.queueItemId, [...(byItem.get(row.queueItemId) ?? []), row]);
  }
  return byItem;
}

export async function rollbackForItem(
  itemId: string,
  approvals: ApprovalRow[],
  client: QueueClient,
) {
  const check = await client.get("checks", itemId);
  if (!check) return 0;
  const events = await client.history("checks", itemId);
  if (!rollbackRequested(check, events)) return 0;
  let rolled = 0;
  for (const approval of approvals) {
    const previous = approval.params?.previousPriority;
    const granted = approval.params?.priority;
    if (!previous || !granted) continue;
    const actor = await ownerQueueActor(approval.workspaceId);
    if (!actor) continue;
    const outcome = await db.transaction(async (tx) => {
      const [task] = await tx
        .select()
        .from(taskTable)
        .where(eq(taskTable.id, approval.targetId))
        .for("update");
      if (!task) return null;
      const [claimed] = await tx
        .update(ownerApprovalTable)
        .set({ queueSyncedStatus: "rolled_back" })
        .where(
          and(
            eq(ownerApprovalTable.id, approval.id),
            eq(ownerApprovalTable.queueSyncedStatus, ACTIVE),
          ),
        )
        .returning({ id: ownerApprovalTable.id });
      if (!claimed) return null;
      if (task.priority !== granted) {
        await writeJournal(
          {
            workspaceId: approval.workspaceId,
            actor,
            action: "approval.rollback_skipped",
            targetType: "task",
            targetId: task.id,
            outcome: "denied",
            detail: `approval ${approval.id}: priority is ${task.priority}, not ${granted}`,
          },
          tx,
        );
        return null;
      }
      const [after] = await tx
        .update(taskTable)
        .set({ priority: previous })
        .where(eq(taskTable.id, task.id))
        .returning();
      if (!after) return null;
      await writeJournal(
        {
          workspaceId: approval.workspaceId,
          actor,
          action: "approval.rolled_back_by_queue_item",
          targetType: "task",
          targetId: task.id,
          outcome: "allowed",
          detail: `approval ${approval.id} set_priority ${task.priority} → ${previous} by «вернуть» on item ${itemId}`,
        },
        tx,
      );
      return { before: task, after };
    });
    if (outcome) {
      await publishTaskMutation(outcome.before, outcome.after, actor.userId, {
        fields: ["priority"],
      });
      rolled += 1;
    }
  }
  return rolled;
}

export type RollbackDeps = {
  client: QueueClient;
  config: OwnerQueueConfig;
};

export async function priorityRollbackPass({ client }: RollbackDeps) {
  const byItem = await activeGrants();
  let rolled = 0;
  for (const [itemId, approvals] of byItem) {
    rolled += await rollbackForItem(itemId, approvals, client);
  }
  return rolled;
}
