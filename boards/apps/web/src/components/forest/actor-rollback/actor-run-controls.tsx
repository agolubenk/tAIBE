import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import type { RollbackRun } from "@/hooks/mutations/forest/use-actor-rollback-run";
import { ActorCardRefLink, refsById, SHOWN } from "./actor-card-ref";
import type { ActorPlan } from "./actor-rollback-types";

// Where the owner turns the actor off (rule 3): an agent on its page, a bare
// key with the API keys. A bearer session is never "active" (it is unchecked).
const DISABLE_ROUTE = (actor: string) =>
  actor.startsWith("agent:")
    ? "/dashboard/settings/account/agents"
    : "/dashboard/settings/account/developer";

// R-023 rules 3–5 and acceptance 12: start, progress of each portion, the
// reason a run stopped and «Continue» after a network error.
export function ActorRunControls({
  workspaceId,
  plan,
  run,
  blocked,
  onStart,
  onResume,
}: {
  workspaceId: string;
  plan: ActorPlan;
  run: RollbackRun;
  // The question about "all time" is open: answer it first.
  blocked: boolean;
  onStart: () => void;
  onResume: () => void;
}) {
  const { t } = useTranslation();
  const key = (name: string) => `workspace:forest.actorRollback.run.${name}`;
  const running = run.phase === "running";
  const active = plan.status === "active";
  const { totals } = run;
  // The portion's own refs win: a failed card may be past the plan's 500 edits.
  const refs = useMemo(
    () =>
      refsById([
        ...plan.cardRefs,
        ...totals.failedCards.flatMap((card) => card.ref ?? []),
      ]),
    [plan.cardRefs, totals.failedCards],
  );
  const message =
    run.phase === "done"
      ? t(key("done"), {
          reverted: totals.reverted,
          conflict: totals.conflict,
          // Not totals.failed: a card may fail once and go back later.
          failed: totals.failedCards.length,
        })
      : run.phase === "stopped"
        ? t(key("stopped"), {
            // The phrase ends the sentence itself.
            error: (run.offline
              ? t("common:error.messages.network")
              : (run.error ?? "")
            ).replace(/\.$/, ""),
          })
        : run.phase === "idle" || run.phase === "running"
          ? null
          : t(key(run.phase));

  return (
    <div className="flex flex-col gap-3 text-sm">
      {active ? (
        <p role="note">
          {t(key("active"))}{" "}
          <Link
            to={DISABLE_ROUTE(plan.actor)}
            className="font-medium underline underline-offset-2"
          >
            {t(key("disable"))}
          </Link>
        </p>
      ) : null}
      {run.phase !== "idle" && run.total > 0 ? (
        <div className="flex flex-col gap-1.5">
          <Progress
            value={Math.min(totals.reverted, run.total)}
            max={run.total}
            aria-label={t(key("progressLabel"))}
          />
          <p aria-live="polite">
            {t(key("progress"), { done: totals.reverted, total: run.total })}
          </p>
        </div>
      ) : null}
      {message ? (
        <p role={run.phase === "done" ? "status" : "alert"}>{message}</p>
      ) : null}
      {totals.failedCards.length > 0 ? (
        <section className="flex flex-col gap-1.5">
          <h3 className="font-medium">{t(key("failedTitle"))}</h3>
          <ul className="flex flex-col gap-1">
            {totals.failedCards.slice(0, SHOWN).map((card) => (
              <li key={card.taskId} className="flex flex-wrap gap-x-2">
                <ActorCardRefLink
                  workspaceId={workspaceId}
                  taskId={card.taskId}
                  refs={refs}
                />
                {card.error ? (
                  <span className="text-muted-foreground text-xs">
                    {card.error.startsWith("permanent: ")
                      ? t("tasks:card.permanence.errors.permanent")
                      : card.error}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {totals.failedCards.length > SHOWN ? (
            <p className="text-muted-foreground text-xs">
              {t("workspace:forest.actorRollback.plan.more", {
                n: totals.failedCards.length - SHOWN,
              })}
            </p>
          ) : null}
        </section>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {run.phase === "stopped" ? (
          <Button disabled={blocked} onClick={onResume}>
            {t(key("continue"))}
          </Button>
        ) : (
          <Button
            variant="destructive"
            disabled={blocked || running || active || plan.counts.revert === 0}
            onClick={onStart}
          >
            {running
              ? t(key("running"))
              : t(key("start"), { count: plan.counts.revert })}
          </Button>
        )}
      </div>
    </div>
  );
}
