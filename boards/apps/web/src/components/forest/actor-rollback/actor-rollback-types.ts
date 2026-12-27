import type planActorRollback from "@/fetchers/forest/plan-actor-rollback";
import type rollbackActor from "@/fetchers/forest/rollback-actor";

// R-023 (TB-43 S43-2): the plan and one portion of a bulk rollback of an actor.
export type ActorPlan = Awaited<ReturnType<typeof planActorRollback>>;
export type ActorPlanEdit = ActorPlan["edits"][number];
export type ActorPortion = Awaited<ReturnType<typeof rollbackActor>>;
export type ActorPortionCard = ActorPortion["cards"][number];
export type ActorCardRef = ActorPlan["cardRefs"][number];

// The actor a row opens the panel for: its exact id and the name to show
// until the plan brings `actorName`.
export type ActorRollbackTarget = { actor: string; name: string };

// R-023 rule 1: the forms of actor the rollback takes, as the server's
// parseActor (forest/history/actor-ref.ts): agent:<userId> without a label,
// key:<apiKeyId>[:label] and bearer:<userId>[:label]. A session label may hold
// spaces («taibe backend», SESSION_LABEL_PATTERN). Owner and member sessions
// and system actors have no rollback.
const ROLLBACK_ACTOR = /^(?:agent:[^:\s]+|(?:key|bearer):[^:\s]+(?::.+)?)$/;

/** The journal's actor id if the bulk rollback takes it, else null. */
export function rollbackTarget(actorId: string | null | undefined) {
  return actorId && ROLLBACK_ACTOR.test(actorId) ? actorId : null;
}
