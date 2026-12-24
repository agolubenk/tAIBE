import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { ownerApprovalTable } from "../../database/forest-schema";
import { taskTable } from "../../database/schema";
import { publishTaskMutation } from "../../task/controllers/task-mutation-effects";
import { VALID_PRIORITIES } from "../../task/validate-task-fields";
import type { ForestActor } from "../actor";
import {
  APPROVAL_TTL_HOURS,
  approvalParamsHash,
} from "../approval/approval-params";
import { lockApprovalTask } from "../approval/locked-target";
import { writeJournal } from "../journal";
import { raisesPriority } from "../wip/wip-limit";
import { relatedCards } from "../wip/raise-related";

export type PriorityGrantCheck = { ok: true } | { ok: false; reason: string };

// TB-314: an owner priorities item allows raising a card's priority. It never
// lowers it, and a related card never rises above the card the owner named.
export function checkPriorityGrant({
  current,
  next,
  relatedPriority,
}: {
  current: string;
  next: string;
  relatedPriority?: string | null;
}): PriorityGrantCheck {
  if (!(VALID_PRIORITIES as readonly string[]).includes(next)) {
    return { ok: false, reason: `invalid priority "${next}"` };
  }
  if (!raisesPriority(current, next)) {
    return {
      ok: false,
      reason: `lowering or keeping the priority (${current} → ${next}) is not allowed; only a raise`,
    };
  }
  if (
    relatedPriority !== undefined &&
    relatedPriority !== null &&
    raisesPriority(relatedPriority, next)
  ) {
    return {
      ok: false,
      reason: `a related card cannot rise above the named card (${next} is higher than ${relatedPriority})`,
    };
  }
  return { ok: true };
}

export type PriorityGrantInput = {
  workspaceId: string;
  userId: string;
  targetId: string;
  value: string;
  actor: ForestActor;
  queueItemId: string;
  queueItemVersion: number | null;
  relatedTo?: string | null;
};

export async function grantPriorityFromQueueItem(input: PriorityGrantInput) {
  if (input.relatedTo === input.targetId) {
    throw new HTTPException(400, {
      message: "relatedTo must differ from targetId",
    });
  }
  const result = await db.transaction(async (tx) => {
    const task = await lockApprovalTask(tx, input.workspaceId, input.targetId);
    let relatedPriority: string | null = null;
    if (input.relatedTo) {
      const related = await relatedCards(task.id, input.workspaceId, tx);
      if (!related.some((card) => card.id === input.relatedTo)) {
        throw new HTTPException(400, {
          message: "relatedTo is not related to the card",
        });
      }
      const [named] = await tx
        .select({ priority: taskTable.priority })
        .from(taskTable)
        .where(eq(taskTable.id, input.relatedTo))
        .limit(1);
      if (!named)
        throw new HTTPException(400, { message: "named card not found" });
      relatedPriority = named.priority;
    }
    const check = checkPriorityGrant({
      current: task.priority,
      next: input.value,
      relatedPriority,
    });
    if (!check.ok) throw new HTTPException(400, { message: check.reason });

    const now = new Date();
    const [after] = await tx
      .update(taskTable)
      .set({ priority: input.value })
      .where(eq(taskTable.id, task.id))
      .returning();
    if (!after) throw new Error("priority update returned no row");

    const [approval] = await tx
      .insert(ownerApprovalTable)
      .values({
        workspaceId: input.workspaceId,
        action: "set_priority",
        targetType: "task",
        targetId: task.id,
        paramsHash: approvalParamsHash("set_priority", task.id, [input.value]),
        params: {
          priority: input.value,
          previousPriority: task.priority,
          ...(input.relatedTo ? { relatedTo: input.relatedTo } : {}),
        },
        reason: `owner queue item ${input.queueItemId} (intent priorities)`,
        requestedByKind: input.actor.kind,
        requestedById: input.actor.id,
        requestedByName: input.actor.name,
        status: "consumed",
        decidedVia: "queue_priorities",
        queueItemId: input.queueItemId,
        queueItemVersion: input.queueItemVersion,
        queueSyncedStatus: "consumed",
        decidedAt: now,
        consumedAt: now,
        expiresAt: new Date(now.getTime() + APPROVAL_TTL_HOURS * 3600 * 1000),
      })
      .returning();
    if (!approval) throw new Error("approval insert returned no row");

    await writeJournal(
      {
        workspaceId: input.workspaceId,
        actor: input.actor,
        action: "approval.applied_by_queue_item",
        targetType: "task",
        targetId: task.id,
        outcome: "allowed",
        detail: `approval ${approval.id} set_priority ${task.priority} → ${input.value} by item ${input.queueItemId}`,
      },
      tx,
    );
    return { approval, before: task, after };
  });
  await publishTaskMutation(result.before, result.after, input.actor.userId, {
    fields: ["priority"],
  });
  return result.approval;
}
