import { HTTPException } from "hono/http-exception";
import type { ForestActor } from "../actor";
import { ForestError } from "../forest-error";
import { writeJournal } from "../journal";
import {
  countEditsElsewhere,
  loadActorEdits,
  loadCardStates,
  type Period,
} from "./actor-edits";
import { type ActorRef, parseActor } from "./actor-ref";
import { planView } from "./actor-plan-view";
import { loadCardRefs } from "./card-refs";
import { revertCount } from "./actor-portion";
import {
  actorComments,
  actorName,
  actorStatus,
  createdCards,
  pendingApprovals,
} from "./actor-trace";
import { type ActorEdit, type CardPlan, planCard } from "./plan-edits";

// R-023 S43-1 (TB-43): the plan of a bulk rollback of one actor.

export const ACTOR_ROLLBACK_ACTION = "card.rollback.actor";

export type ActorRequest = {
  workspaceId: string;
  actor: string;
  period: Period;
  caller: ForestActor;
};

// Journals a refused call and throws the error.
export async function refuseActorCall(
  request: ActorRequest,
  error: ForestError,
): Promise<never> {
  await writeJournal({
    workspaceId: request.workspaceId,
    actor: request.caller,
    action: ACTOR_ROLLBACK_ACTION,
    targetType: "actor",
    targetId: request.actor.slice(0, 200),
    outcome: "denied",
    detail: error.message,
  });
  throw error;
}

// The owner only (assumption Д1): an agent or a member gets 403, journaled
// (acceptance 5).
export async function resolveActorRequest(
  request: ActorRequest,
): Promise<ActorRef> {
  if (request.caller.kind !== "owner-ui") {
    await refuseActorCall(
      request,
      new ForestError(
        "owner_session_required",
        "a rollback of an actor is the owner's action",
      ),
    );
  }
  const ref = parseActor(request.actor);
  if (!ref) {
    throw new HTTPException(400, {
      message:
        "actor: agent:<userId>, key:<apiKeyId>[:label] or bearer:<userId>[:label]",
    });
  }
  const { since, until } = request.period;
  if (until && until < since) {
    throw new HTTPException(400, { message: "until is before since" });
  }
  return ref;
}

export type ActorPlans = {
  plans: CardPlan[];
  edits: Map<string, ActorEdit[]>;
  reverts: number;
};

// One plan per card the actor edited; a card deleted since has no plan.
export async function loadActorPlans(
  workspaceId: string,
  ref: ActorRef,
  period: Period,
): Promise<ActorPlans> {
  const edits = await loadActorEdits(workspaceId, ref, period);
  const states = await loadCardStates([...edits.keys()]);
  const plans: CardPlan[] = [];
  for (const [taskId, cardEdits] of edits) {
    const state = states.get(taskId);
    if (state) plans.push(planCard(taskId, cardEdits, state));
  }
  const reverts = plans.reduce((sum, plan) => sum + revertCount(plan), 0);
  return { plans, edits, reverts };
}

const BEARER_WARNING =
  "a bearer session is not checked: sign it out before the rollback, or edits it makes meanwhile stay";

// Nothing is written. The plan builds also for an active actor (rule 3).
export async function planActorRollback(request: ActorRequest) {
  const ref = await resolveActorRequest(request);
  const { workspaceId, period } = request;
  const [{ plans }, status, name, created, comments, approvals, elsewhere] =
    await Promise.all([
      loadActorPlans(workspaceId, ref, period),
      actorStatus(ref),
      actorName(workspaceId, ref),
      createdCards(workspaceId, ref, period),
      actorComments(workspaceId, ref, period),
      pendingApprovals(workspaceId, ref, period),
      countEditsElsewhere(workspaceId, ref, period),
    ]);
  const view = planView(plans);
  // Every card the answer names: the panel shows and links them by these.
  const cardRefs = await loadCardRefs(workspaceId, [
    ...view.edits.map((edit) => edit.taskId),
    ...created.items,
    ...comments.items.map((comment) => comment.taskId),
  ]);
  return {
    actor: ref.base,
    actorName: name,
    status,
    warnings: status === "unchecked" ? [BEARER_WARNING] : [],
    ...view,
    cardRefs,
    created,
    comments,
    pendingApprovals: approvals.length,
    editsElsewhere: elsewhere,
  };
}
