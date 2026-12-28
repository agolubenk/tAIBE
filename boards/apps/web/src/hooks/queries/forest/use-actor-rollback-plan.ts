import { useQuery } from "@tanstack/react-query";
import {
  type ActorPeriod,
  periodSince,
} from "@/components/forest/actor-rollback/actor-period";
import planActorRollback from "@/fetchers/forest/plan-actor-rollback";
import { forestKeys } from "./forest-keys";

export const actorPlanKey = (
  workspaceId: string,
  actor: string,
  period: ActorPeriod,
) => [...forestKeys.all(workspaceId), "actor-plan", actor, period] as const;

// R-023 (TB-43 S43-2): the plan of a bulk rollback. `since` is taken once per
// fetch and travels with the plan, so the rollback runs on the same period.
// The plan is about 100 KB at its 500-edit cap: no polling and no refetch on
// focus; the panel asks for a new plan after a rollback or a refusal.
function useActorRollbackPlan({
  workspaceId,
  actor,
  period,
  enabled,
}: {
  workspaceId: string;
  actor: string;
  period: ActorPeriod;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: actorPlanKey(workspaceId, actor, period),
    queryFn: async () => {
      const since = periodSince(period, new Date());
      const plan = await planActorRollback({ workspaceId, actor, since });
      return { since, plan };
    },
    enabled: enabled && Boolean(workspaceId && actor),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export default useActorRollbackPlan;
