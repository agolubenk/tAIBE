import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ForestListState } from "@/components/forest/forest-list-state";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@/components/ui/sheet";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import useActorRollbackRun from "@/hooks/mutations/forest/use-actor-rollback-run";
import useActorRollbackPlan from "@/hooks/queries/forest/use-actor-rollback-plan";
import useGetWorkspaces from "@/hooks/queries/workspace/use-get-workspaces";
import { forestRefusal } from "@/lib/forest-refusal";
import {
  ACTOR_PERIODS,
  type ActorPeriod,
  DEFAULT_ACTOR_PERIOD,
} from "./actor-period";
import { ActorPlanSummary } from "./actor-plan-summary";
import type { ActorRollbackTarget } from "./actor-rollback-types";
import { ActorRunControls } from "./actor-run-controls";

// R-023 (TB-43 S43-2): the owner's panel of an actor's edits. One sheet per
// page; the rows only say which actor to open. Full screen on a phone.
export function ActorRollbackSheet({
  workspaceId,
  target,
  onClose,
}: {
  workspaceId: string;
  target: ActorRollbackTarget | null;
  onClose: () => void;
}) {
  return (
    <Sheet open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetPopup side="right" className="max-sm:w-full max-sm:max-w-none">
        {target ? (
          <ActorRollbackPanel
            key={target.actor}
            workspaceId={workspaceId}
            target={target}
          />
        ) : null}
      </SheetPopup>
    </Sheet>
  );
}

const isPeriod = (value: unknown): value is ActorPeriod =>
  (ACTOR_PERIODS as readonly unknown[]).includes(value);

// Words for the plan's refusals a person can act on; others show their text.
const PLAN_REFUSALS: Record<string, string> = {
  too_large: "workspace:forest.actorRollback.plan.tooLarge",
  owner_session_required: "workspace:forest.actorRollback.plan.ownerOnly",
};

export function ActorRollbackPanel({
  workspaceId,
  target,
}: {
  workspaceId: string;
  target: ActorRollbackTarget;
}) {
  const { t } = useTranslation();
  const [period, setPeriod] = useState<ActorPeriod>(DEFAULT_ACTOR_PERIOD);
  // Rule 2: "all" also takes the actor's honest work: it asks first.
  const [askAll, setAskAll] = useState(false);
  const { run, start, resume, reset } = useActorRollbackRun({
    workspaceId,
    actor: target.actor,
  });
  const running = run.phase === "running";
  const query = useActorRollbackPlan({
    workspaceId,
    actor: target.actor,
    period,
    enabled: true,
  });
  const plan = query.data?.plan;
  // A stopped run keeps its count and «Continue» when the plan's refresh fails
  // on the same broken network.
  const keepRun = plan !== undefined && (running || run.phase === "stopped");
  // The settings pages do not show which workspace the rollback works in.
  const { data: workspaces } = useGetWorkspaces();
  const workspaceName = workspaces?.find(({ id }) => id === workspaceId)?.name;
  const refusal = forestRefusal(query.error);
  const refusalKey = refusal ? PLAN_REFUSALS[refusal.code] : undefined;

  const choose = (next: ActorPeriod) => {
    if (next === period) {
      // Back to the shown period: the question about "all" is off.
      setAskAll(false);
      return;
    }
    if (next === "all") {
      setAskAll(true);
      return;
    }
    setAskAll(false);
    reset();
    setPeriod(next);
  };

  const quiet =
    plan !== undefined &&
    plan.edits.length === 0 &&
    plan.created.total === 0 &&
    plan.comments.total === 0 &&
    plan.pendingApprovals === 0;

  return (
    <>
      <SheetHeader>
        <SheetTitle>
          {t("workspace:forest.actorRollback.title", {
            name: plan?.actorName ?? target.name,
          })}
        </SheetTitle>
        <SheetDescription>
          {workspaceName ? (
            <span className="block font-medium text-foreground">
              {t("workspace:forest.actorRollback.workspace", {
                name: workspaceName,
              })}
            </span>
          ) : null}
          {t("workspace:forest.actorRollback.description")}
        </SheetDescription>
      </SheetHeader>
      <SheetPanel className="flex flex-col gap-4">
        <ToggleGroup
          variant="outline"
          size="sm"
          aria-label={t("workspace:forest.actorRollback.period.label")}
          value={[askAll ? "all" : period]}
          disabled={running}
          onValueChange={(value) => {
            const next = value[0];
            if (isPeriod(next)) choose(next);
          }}
        >
          {ACTOR_PERIODS.map((item) => (
            <ToggleGroupItem key={item} value={item}>
              {t(`workspace:forest.actorRollback.period.${item}`)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {askAll ? (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-lg border border-warning/32 bg-warning/4 p-3 text-sm"
          >
            <p>{t("workspace:forest.actorRollback.period.confirmAll")}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setAskAll(false);
                  reset();
                  setPeriod("all");
                }}
              >
                {t("workspace:forest.actorRollback.period.confirmAllYes")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setAskAll(false)}
              >
                {t("workspace:forest.actorRollback.period.confirmAllNo")}
              </Button>
            </div>
          </div>
        ) : null}
        <ForestListState
          isLoading={query.isPending}
          isError={query.isError && !keepRun}
          error={
            refusalKey
              ? t(refusalKey)
              : (refusal?.reason ?? query.error?.message)
          }
          isEmpty={quiet}
          empty={t("workspace:forest.actorRollback.plan.empty")}
          onRetry={() => void query.refetch()}
        >
          {plan && query.data ? (
            <div className="flex flex-col gap-4">
              <ActorPlanSummary workspaceId={workspaceId} plan={plan} />
              <ActorRunControls
                workspaceId={workspaceId}
                plan={plan}
                run={run}
                blocked={askAll}
                onStart={() =>
                  start({
                    since: query.data.since,
                    expectEdits: plan.counts.revert,
                  })
                }
                onResume={resume}
              />
            </div>
          ) : null}
        </ForestListState>
      </SheetPanel>
    </>
  );
}
