import { eq } from "drizzle-orm";
import db from "../../database";
import { cardMetaTable } from "../../database/forest-schema";
import type { ForestActor } from "../actor";
import { writeCardMeta } from "../card/write-card-meta";
import { ForestError } from "../forest-error";
import {
  canonicalJson,
  type PermanenceState,
  resetsDueDate,
  sameJson,
} from "../permanence/decide-permanence-write";
import {
  PERMANENCE,
  type Permanence,
  parsePermanenceParams,
} from "../permanence/permanence-params";
import { publishCategoryChange } from "../permanence/publish-category-change";
import { assertCategoryFits } from "../permanence/resolve-permanence";
import { assertTaskInWorkspace } from "../task-scope";
import type { Tx } from "../tx";
import type { ActionOutcome } from "./action-outcome";
import { ApprovalFailure } from "./approval-failure";
import { approvalParamsHash, SET_PERMANENCE } from "./approval-params";
import { lockApprovalTask } from "./locked-target";
import type { ApprovalRow } from "./run-approval-action";

// TB-45 rule 2: what the owner approves — the category with its params, or
// null and null to remove the category.
export type PermanenceRequest = {
  permanence: Permanence | null;
  permanenceParams: Record<string, unknown> | null;
};

// Checked as a card write checks them, at the request and again at «да»:
// params that do not fit the category are 400 permanence_invalid.
function checkRequest(request: PermanenceRequest): PermanenceState {
  if (request.permanence === null) {
    if (request.permanenceParams !== null) {
      throw new ForestError(
        "permanence_invalid",
        "removing the category takes permanenceParams null",
      );
    }
    return { permanence: null, params: null };
  }
  const parsed = parsePermanenceParams(
    request.permanence,
    request.permanenceParams,
  );
  if (!parsed.ok) throw new ForestError("permanence_invalid", parsed.message);
  return { permanence: request.permanence, params: parsed.params };
}

// The stored params are strings: the category ("" — none) and the params
// as canonical JSON ("" — none). The hash binds both by content.
function storedParams(state: PermanenceState): Record<string, string> {
  return {
    permanence: state.permanence ?? "",
    permanenceParams: state.params === null ? "" : canonicalJson(state.params),
  };
}

function hashItems(stored: Record<string, string>) {
  return [
    `permanence:${stored.permanence || "none"}`,
    `params:${stored.permanenceParams || "null"}`,
  ];
}

export async function permanenceApprovalTarget(
  workspaceId: string,
  userId: string,
  taskId: string,
  request: PermanenceRequest | undefined,
) {
  if (!request) {
    throw new ForestError(
      "permanence_invalid",
      "set_permanence needs permanence: {permanence, permanenceParams}",
    );
  }
  await assertTaskInWorkspace(taskId, workspaceId, userId);
  const state = checkRequest(request);
  // The owner never gets a request that is sure to fail (409 final_status).
  if (state.permanence !== null) await assertCategoryFits(db, taskId);
  const params = storedParams(state);
  return { targetType: "task" as const, items: hashItems(params), params };
}

function approvedRequest(approval: ApprovalRow): PermanenceRequest {
  const params = approval.params ?? {};
  const { permanence, permanenceParams } = params;
  if (permanence === undefined || permanenceParams === undefined) {
    throw new ApprovalFailure("params_missing");
  }
  const hash = approvalParamsHash(
    SET_PERMANENCE,
    approval.targetId,
    hashItems(params),
  );
  if (
    hash !== approval.paramsHash ||
    (permanence !== "" &&
      !(PERMANENCE as readonly string[]).includes(permanence))
  ) {
    throw new ApprovalFailure("params_mismatch");
  }
  return {
    permanence: permanence === "" ? null : (permanence as Permanence),
    permanenceParams:
      permanenceParams === "" ? null : JSON.parse(permanenceParams),
  };
}

// The «да» writes the category as the owner's own write: the task row is
// locked for update, so no status change or category write slips in between.
export async function applyPermanence(
  tx: Tx,
  approval: ApprovalRow,
  actor: ForestActor,
): Promise<ActionOutcome> {
  const request = approvedRequest(approval);
  const task = await lockApprovalTask(
    tx,
    approval.workspaceId,
    approval.targetId,
  );
  const after = checkRequest(request);
  if (after.permanence !== null) await assertCategoryFits(tx, task.id);
  const [stored] = await tx
    .select({
      permanence: cardMetaTable.permanence,
      params: cardMetaTable.permanenceParams,
    })
    .from(cardMetaTable)
    .where(eq(cardMetaTable.taskId, task.id))
    .for("update");
  const before: PermanenceState = {
    permanence: stored?.permanence ?? null,
    params: stored?.params ?? null,
  };
  if (
    before.permanence === after.permanence &&
    sameJson(before.params, after.params)
  ) {
    return { steps: [], publish: async () => {} };
  }
  await writeCardMeta({
    taskId: task.id,
    workspaceId: approval.workspaceId,
    patch: {
      permanence: after.permanence,
      permanenceParams: after.params,
      ...(resetsDueDate(before, after) ? { nextDueAt: null } : {}),
    },
    actorId: actor.id,
    executor: tx,
  });
  return {
    steps: [
      {
        targetType: "task",
        targetId: task.id,
        field: "permanence",
        from: before.permanence,
        to: after.permanence,
      },
    ],
    publish: () => publishCategoryChange(task.id, actor.id),
  };
}
