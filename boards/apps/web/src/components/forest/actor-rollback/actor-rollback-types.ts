import type planActorRollback from "@/fetchers/forest/plan-actor-rollback";
import type rollbackActor from "@/fetchers/forest/rollback-actor";

// R-023 (TB-43 S43-2): the plan and one portion of a bulk rollback of an actor.
export type ActorPlan = Awaited<ReturnType<typeof planActorRollback>>;
export type ActorPlanEdit = ActorPlan["edits"][number];
export type ActorPortion = Awaited<ReturnType<typeof rollbackActor>>;
export type ActorPortionCard = ActorPortion["cards"][number];
