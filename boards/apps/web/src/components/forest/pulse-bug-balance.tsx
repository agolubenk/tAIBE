import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import useBugBalance from "@/hooks/queries/forest/use-bug-balance";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { ForestListState } from "./forest-list-state";
import { signed } from "./pulse-bug-limit";
import { PulseBugLimitsForm } from "./pulse-bug-limits-form";
import { PulseSection } from "./pulse-section";

// TB-171 (R-073, F-23-3): bugs against the product's limits. Over a limit the
// Pulse shows a signal; nothing is blocked. «Bugs before features» is the
// agents' order of work (.claude/rules/01-base.md), not a reorder done here.
export function PulseBugBalance({ workspaceId }: { workspaceId: string }) {
  const { t } = useTranslation();
  const balance = useBugBalance(workspaceId);
  const { canManageSettings } = useWorkspacePermission();
  const [editing, setEditing] = useState(false);
  const data = balance.data;
  const over = Boolean(data && (data.over.openBugs || data.over.weeklyGrowth));
  const limit = (value: number | null) =>
    value === null
      ? t("workspace:forest.pulse.bugBalance.noLimit")
      : t("workspace:forest.pulse.bugBalance.limit", { limit: value });

  return (
    <PulseSection
      title={t("workspace:forest.pulse.bugBalance.title")}
      // A hint only: the API checks manage_settings on every save.
      action={
        canManageSettings() && data && !editing
          ? {
              label: t("workspace:forest.pulse.bugBalance.edit"),
              onClick: () => setEditing(true),
            }
          : undefined
      }
    >
      <ForestListState
        isLoading={balance.isLoading}
        isError={balance.isError}
        onRetry={() => void balance.refetch()}
        isEmpty={false}
        empty=""
      >
        {data ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-3 py-2 text-sm">
              <span>
                {t("workspace:forest.pulse.bugBalance.open", {
                  count: data.openBugs,
                })}{" "}
                <span className="text-muted-foreground">
                  ({limit(data.settings.openBugs)})
                </span>
              </span>
              <span>
                {t("workspace:forest.pulse.bugBalance.week", {
                  growth: signed(data.weeklyGrowth),
                  created: data.newBugs,
                  closed: data.closedBugs,
                })}{" "}
                <span className="text-muted-foreground">
                  ({limit(data.settings.weeklyGrowth)})
                </span>
              </span>
              {over ? (
                <Badge variant="warning">
                  {t("workspace:forest.pulse.bugBalance.over")}
                </Badge>
              ) : null}
            </div>
            {editing ? (
              <PulseBugLimitsForm
                workspaceId={workspaceId}
                limits={data.settings}
                onDone={() => setEditing(false)}
              />
            ) : null}
          </div>
        ) : null}
      </ForestListState>
    </PulseSection>
  );
}
