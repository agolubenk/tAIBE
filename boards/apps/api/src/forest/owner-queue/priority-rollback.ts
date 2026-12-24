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
  const byTask = new Map<string, ApprovalRow[]>();
  for (const approval of approvals) {
    byTask.set(approval.targetId, [
      ...(byTask.get(approval.targetId) ?? []),
      approval,
    ]);
  }
  let rolled = 0;
  for (const [taskId, grants] of byTask) {
    // The chain goes back to the priority before the first grant of this item;
    // each grant is marked rolled back so no step repeats.
    const ordered = [...grants].sort(
      (a, b) =>
        (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) ||
        a.id.localeCompare(b.id),
    );
    const first = ordered[0];
    const latest = ordered[ordered.length - 1];
    const original = first?.params?.previousPriority;
    const lastGranted = latest?.params?.priority;
    if (!first || !original || !lastGranted) continue;
    const actor = await ownerQueueActor(first.workspaceId);
    if (!actor) continue;
    const outcome = await db.transaction(async (tx) => {
      const [task] = await tx
        .select()
        .from(taskTable)
        .where(eq(taskTable.id, taskId))
        .for("update");
      if (!task) return null;
      let claimed = 0;
      for (const approval of ordered) {
        const [row] = await tx
          .update(ownerApprovalTable)
          .set({ queueSyncedStatus: "rolled_back" })
          .where(
            and(
              eq(ownerApprovalTable.id, approval.id),
              eq(ownerApprovalTable.queueSyncedStatus, ACTIVE),
            ),
          )
          .returning({ id: ownerApprovalTable.id });
        if (row) claimed += 1;
      }
      if (claimed === 0) return null;
      if (task.priority !== lastGranted) {
        await writeJournal(
          {
            workspaceId: first.workspaceId,
            actor,
            action: "approval.rollback_skipped",
            targetType: "task",
            targetId: task.id,
            outcome: "denied",
            detail: `priority is ${task.priority}, not ${lastGranted}`,
          },
          tx,
        );
        return null;
      }
      const [after] = await tx
        .update(taskTable)
        .set({ priority: original })
        .where(eq(taskTable.id, task.id))
        .returning();
      if (!after) return null;
      await writeJournal(
        {
          workspaceId: first.workspaceId,
          actor,
          action: "approval.rolled_back_by_queue_item",
          targetType: "task",
          targetId: task.id,
          outcome: "allowed",
          detail: `set_priority ${task.priority} → ${original} by «вернуть» on item ${itemId}`,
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
