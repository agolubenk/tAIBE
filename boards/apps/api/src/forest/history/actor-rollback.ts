import db from "../../database";
import type { ForestActor } from "../actor";
import type { AgentHeaders } from "../agent-guard/agent-headers";
import { decideAndApply } from "../approval/decide-and-apply";
import { cardMetaPatch } from "../card/card-patch";
import { loadCardMeta, toCardMeta } from "../card/card-meta";
import { setCardMeta } from "../card/set-card-meta";
import { ForestError } from "../forest-error";
import { writeJournal } from "../journal";
import { withLockedTask } from "../../task/controllers/with-locked-task";
import { actorStatus, pendingApprovals } from "./actor-trace";
import {
  ACTOR_ROLLBACK_ACTION,
  type ActorRequest,
  loadActorPlans,
  refuseActorCall,
  resolveActorRequest,
} from "./actor-plan";
import { takePortion, revertCount } from "./actor-portion";
import {
  actorJournalDetail,
  type CardOutcome,
  countOutcomes,
} from "./actor-summary";
import { currentMetaFields, currentTaskFields } from "./history-fields";
import { type ActorEdit, type PlannedEdit, planCard } from "./plan-edits";
import { defaultFields } from "./restore-meta";
import { applyTaskRestore, publishTaskRestore } from "./restore-task";
import { loadCardRefs } from "./card-refs";
import { ROLLBACK_ACTION } from "./rollback-card";

// R-023 S43-1 (TB-43): the rollback of one actor, one portion per call.

export const ROLLBACK_NOTE = "R-023: the key's edits were rolled back";

export type ActorRollbackRequest = ActorRequest & {
  expectEdits: number;
  headers: AgentHeaders;
};

export async function rollbackActor(request: ActorRollbackRequest) {
  const ref = await resolveActorRequest(request);
  const { workspaceId, period, caller } = request;
  if ((await actorStatus(ref)) === "active") {
    await refuseActorCall(
      request,
      new ForestError(
        "actor_active",
        "disable the agent or the key first; it could write during the rollback",
      ),
    );
  }
  const { plans, edits, reverts } = await loadActorPlans(
    workspaceId,
    ref,
    period,
  );
  if (reverts > request.expectEdits) {
    await refuseActorCall(
      request,
      new ForestError(
        "plan_changed",
        `${reverts} edits to revert, the call expected ${request.expectEdits}; build the plan again`,
      ),
    );
  }
  const approvalsRejected = await rejectApprovals(workspaceId, ref, request);

  const outcomes: CardOutcome[] = [];
  // One card at a time: each holds its row lock only for its own write.
  const portion = takePortion(plans);
  for (const plan of portion) {
    outcomes.push(
      await rollbackCardOf({
        workspaceId,
        taskId: plan.taskId,
        edits: edits.get(plan.taskId) ?? [],
        caller,
        headers: request.headers,
        actorBase: ref.base,
      }),
    );
  }
  // Cards with nothing to write still have a verdict to report (conflict,
  // already, fixed): the plan showed them, and the owner must see them here
  // too. They cost no write and do not count against the portion.
  const written = new Set(portion.map((plan) => plan.taskId));
  for (const plan of plans) {
    if (written.has(plan.taskId) || revertCount(plan) > 0) continue;
    outcomes.push({ taskId: plan.taskId, ok: true, edits: plan.edits });
  }
  const counts = countOutcomes(outcomes);
  const remaining = Math.max(0, reverts - counts.reverted);
  await writeJournal({
    workspaceId,
    actor: caller,
    action: ACTOR_ROLLBACK_ACTION,
    targetType: "actor",
    targetId: ref.base,
    outcome: "allowed",
    detail: actorJournalDetail({
      actor: ref.base,
      since: period.since,
      until: period.until,
      counts,
      remaining,
    }),
  });
  return {
    counts,
    remaining,
    approvalsRejected,
    cards: outcomes.map(cardResult),
    cardRefs: await loadCardRefs(
      workspaceId,
      outcomes.map((outcome) => outcome.taskId),
    ),
  };
}

export type CardResult = {
  taskId: string;
  ok: boolean;
  error: string | null;
  reverted: number;
  conflicts: { historyId: string; reason: string }[];
};

// What the owner reads per card: the edits written and the ones that stay.
export function cardResult(outcome: CardOutcome): CardResult {
  if (!outcome.ok) {
    const { taskId, error } = outcome;
    return { taskId, ok: false, error, reverted: 0, conflicts: [] };
  }
  return {
    taskId: outcome.taskId,
    ok: true,
    error: null,
    reverted: outcome.edits.filter((edit) => edit.verdict === "revert").length,
    conflicts: outcome.edits
      .filter((edit) => edit.verdict === "conflict" || edit.verdict === "fixed")
      .map((edit) => ({
        historyId: edit.historyId,
        reason: edit.reason ?? "",
      })),
  };
}

// Assumption Д3: the actor's open requests are rejected the way the owner's
// «нет» rejects them, so the owner-queue item gets the outcome.
async function rejectApprovals(
  workspaceId: string,
  ref: Parameters<typeof pendingApprovals>[1],
  request: ActorRollbackRequest,
): Promise<number> {
  let rejected = 0;
  for (const approvalId of await pendingApprovals(
    workspaceId,
    ref,
    request.period,
  )) {
    const outcome = await decideAndApply({
      approvalId,
      workspaceId,
      decision: "rejected",
      actor: request.caller,
      answer: {
        via: "ui",
        answeredAt: new Date(),
        answeredBy: request.caller.name,
        note: ROLLBACK_NOTE,
      },
    });
    if (outcome.kind !== "not_pending") rejected += 1;
  }
  return rejected;
}

type CardRollback = {
  workspaceId: string;
  taskId: string;
  edits: ActorEdit[];
  caller: ForestActor;
  headers: AgentHeaders;
  actorBase: string;
};

// The card is planned again with its values now: the plan the owner saw may
// be old (rule 6).
async function rollbackCardOf(input: CardRollback): Promise<CardOutcome> {
  const { taskId } = input;
  const written: PlannedEdit[] = [];
  try {
    const taskEdits = await rollbackTaskPart(input, written);
    const metaEdits = await rollbackMetaPart(input, written);
    return { taskId, ok: true, edits: [...taskEdits, ...metaEdits] };
  } catch (error) {
    // A failed card counts none of its edits; the ones written before the
    // failure are still journaled, and the next call sees them as already.
    return {
      taskId,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await journalReverted(input, written);
  }
}

// The task fields: one write under the row lock, kaneo's checks and events.
async function rollbackTaskPart(
  input: CardRollback,
  written: PlannedEdit[],
): Promise<PlannedEdit[]> {
  const { workspaceId, taskId, caller } = input;
  const edits = input.edits.filter((edit) => edit.kind === "task");
  if (edits.length === 0) return [];
  const { before, after } = await withLockedTask(taskId, async (tx, row) => {
    const fields = await currentTaskFields(tx, taskId);
    const plan = planCard(taskId, edits, { task: fields, meta: {} });
    const changed =
      Object.keys(plan.restore.task).length > 0
        ? await applyTaskRestore(
            tx,
            row,
            plan.restore.task,
            workspaceId,
            caller,
          )
        : null;
    return { plan, changed };
  });
  written.push(...reverted(after.plan.edits));
  if (after.changed) await publishTaskRestore(before, after.changed, caller);
  return after.plan.edits;
}

// The card fields: setCardMeta against the revision read before the values,
// so a write in between fails this card instead of being overwritten.
async function rollbackMetaPart(
  input: CardRollback,
  written: PlannedEdit[],
): Promise<PlannedEdit[]> {
  const { workspaceId, taskId, caller } = input;
  const edits = input.edits.filter((edit) => edit.kind === "meta");
  if (edits.length === 0) return [];
  const stored = await loadCardMeta(taskId);
  const fields = (await currentMetaFields(db, taskId)) ?? defaultFields(taskId);
  const plan = planCard(taskId, edits, { task: {}, meta: fields });
  if (Object.keys(plan.restore.meta).length > 0) {
    const patch = cardMetaPatch.safeParse(plan.restore.meta);
    if (!patch.success) {
      throw new ForestError(
        "history_conflict",
        "the recorded values no longer fit the card fields",
      );
    }
    await setCardMeta({
      workspaceId,
      taskId,
      actor: caller,
      headers: input.headers,
      patch: patch.data,
      expectedRevision: toCardMeta(taskId, stored).revision,
    });
  }
  written.push(...reverted(plan.edits));
  return plan.edits;
}

const reverted = (edits: readonly PlannedEdit[]) =>
  edits.filter((edit) => edit.verdict === "revert");

async function journalReverted(input: CardRollback, edits: PlannedEdit[]) {
  for (const edit of edits) {
    await writeJournal({
      workspaceId: input.workspaceId,
      actor: input.caller,
      action: ROLLBACK_ACTION,
      targetType: "task",
      targetId: input.taskId,
      outcome: "allowed",
      detail: `history ${edit.historyId}: ${edit.fields.join(",")}${edit.autofillId ? `; autofill ${edit.autofillId}` : ""}; actor ${input.actorBase}`,
    });
  }
}
