import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "@/lib/format";
import { ActorCardRefLink, refsById } from "./actor-card-ref";
import type { ActorPlan } from "./actor-rollback-types";

// Rows of a long list the panel draws: the plan holds up to 500 edits and
// 200 created cards, too many for a weak phone at once.
const SHOWN = 20;

// What the rollback would do (R-023 rules 3, 5, 8 and the actor's trace).
export function ActorPlanSummary({
  workspaceId,
  plan,
}: {
  workspaceId: string;
  plan: ActorPlan;
}) {
  const { t } = useTranslation();
  const refs = useMemo(() => refsById(plan.cardRefs), [plan.cardRefs]);
  const conflicts = plan.edits.filter((edit) => edit.verdict === "conflict");
  const key = (name: string) => `workspace:forest.actorRollback.plan.${name}`;
  const { counts } = plan;

  return (
    <div className="flex flex-col gap-3 text-sm">
      {plan.status === "unchecked" ? (
        <p
          role="note"
          className="rounded-lg border border-warning/32 bg-warning/4 p-3"
        >
          {t(key("unchecked"))}
        </p>
      ) : null}
      <ul className="flex flex-col gap-1">
        <li className="font-medium">
          {t(key("toRevert"), { count: counts.revert })}{" "}
          {t(key("cards"), { count: plan.cards })}
        </li>
        {counts.already > 0 ? (
          <li>{t(key("already"), { n: counts.already })}</li>
        ) : null}
        {counts.conflict > 0 ? (
          <li>{t(key("conflict"), { n: counts.conflict })}</li>
        ) : null}
        {counts.fixed > 0 ? (
          <li>{t(key("fixed"), { n: counts.fixed })}</li>
        ) : null}
        {plan.pendingApprovals > 0 ? (
          <li>{t(key("approvals"), { n: plan.pendingApprovals })}</li>
        ) : null}
        {plan.comments.total > 0 ? (
          <li>{t(key("comments"), { n: plan.comments.total })}</li>
        ) : null}
        {plan.editsElsewhere > 0 ? (
          <li>{t(key("elsewhere"), { n: plan.editsElsewhere })}</li>
        ) : null}
      </ul>
      {plan.truncated ? (
        <p role="note" className="text-muted-foreground">
          {t(key("truncated"))}
        </p>
      ) : null}
      {conflicts.length > 0 ? (
        <section className="flex flex-col gap-1.5">
          <h3 className="font-medium">{t(key("conflictsTitle"))}</h3>
          <ul className="flex flex-col gap-1.5">
            {conflicts.slice(0, SHOWN).map((edit) => (
              <li
                key={edit.historyId}
                className="flex flex-col gap-0.5 rounded-lg border bg-card px-3 py-2"
              >
                <ActorCardRefLink
                  workspaceId={workspaceId}
                  taskId={edit.taskId}
                  refs={refs}
                />
                <span className="text-muted-foreground text-xs">
                  {edit.fields.join(", ")}
                  {" · "}
                  {formatDateTime(edit.createdAt)}
                </span>
                {edit.reason ? (
                  <span className="text-muted-foreground text-xs">
                    {edit.reason}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {conflicts.length > SHOWN ? (
            <p className="text-muted-foreground text-xs">
              {t(key("more"), { n: conflicts.length - SHOWN })}
            </p>
          ) : null}
        </section>
      ) : null}
      {plan.created.total > 0 ? (
        <section className="flex flex-col gap-1.5">
          <h3 className="font-medium">
            {t(key("created"), { n: plan.created.total })}
          </h3>
          <ul className="flex flex-col gap-1">
            {plan.created.items.slice(0, SHOWN).map((taskId) => (
              <li key={taskId} className="flex min-w-0">
                <ActorCardRefLink
                  workspaceId={workspaceId}
                  taskId={taskId}
                  refs={refs}
                />
              </li>
            ))}
          </ul>
          {plan.created.total > SHOWN ? (
            <p className="text-muted-foreground text-xs">
              {t(key("more"), {
                n:
                  plan.created.total -
                  Math.min(SHOWN, plan.created.items.length),
              })}
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
